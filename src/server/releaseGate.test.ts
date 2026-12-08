import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  buildCombinedTestReport,
  parseTapOutput,
  REQUIRED_WALLET_AUDIT_IDS,
} from './testRunnerHelpers.ts';
import {
  assessReleaseGateStatus,
  evaluateReleaseGate,
  isExactMariaDb11413Version,
  parseMariadb025Report,
  parseTestRunnerJsonSummary,
} from '../../scripts/release.mjs';
import {
  assertModeBDatabaseIsolation,
  assertPreProvisionedDatabaseEmpty,
  cleanupPreProvisionedDatabaseObjects,
  createModeBOwnershipTracker,
  MariaDbDisposableConfigError,
  parseMariaDbSchemaPattern,
  resolveMariaDbVerificationConfig,
  validateDisposableMariaDbConfig,
  validateMariaDbTestUsername,
  validatePreProvisionedTestDbName,
  type DatabaseObjectInventory,
  type ModeBObjectOwnershipInventory,
  type SqlQueryable,
} from '../../scripts/verifyMariadb025Hardening.ts';
import { MysqlDatabase } from './dbMysql.ts';
import { V24ArchiveError } from './v24ReferralArchive.ts';

function makePassingTapOutput(auditIds: readonly string[] = REQUIRED_WALLET_AUDIT_IDS): string {
  const lines = [
    'TAP version 14',
    '# Subtest: AURUM Phase 4 Wallet Security Audit — Concurrency, Validation & Auditability',
    ...auditIds.map((id, idx) => `    ok ${idx + 1} - ${id}: Verified scenario ${idx + 1}`),
    `    1..${auditIds.length}`,
    'ok 1 - AURUM Phase 4 Wallet Security Audit — Concurrency, Validation & Auditability',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ];
  return lines.join('\n');
}

function makePassingMariadb025Report(mode: 'LOCAL_DISPOSABLE' | 'PREPROVISIONED_CPANEL' = 'LOCAL_DISPOSABLE') {
  const targetDbs =
    mode === 'PREPROVISIONED_CPANEL'
      ? ['newsycpt_test_fresh', 'newsycpt_test_upgrade', 'newsycpt_test_interrupt']
      : ['aurum_p3_fresh_1', 'aurum_p3_upgrade_1', 'aurum_p3_interrupt_1'];

  return {
    overallStatus: 'PASSED',
    status: 'PASSED',
    synthetic: false,
    reportSource: 'LIVE_MARIADB_EXECUTION',
    verificationMode: mode,
    modeLabel:
      mode === 'PREPROVISIONED_CPANEL'
        ? 'Mode B — Pre-provisioned cPanel test databases'
        : 'Mode A — Local disposable databases',
    targetMigration: '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
    migrationOrderVerified: 25,
    isolationVerified: true,
    ownershipTrackingComplete: mode === 'PREPROVISIONED_CPANEL' ? true : undefined,
    unexpectedObjectsDetected: mode === 'PREPROVISIONED_CPANEL' ? false : undefined,
    ownershipTracking:
      mode === 'PREPROVISIONED_CPANEL'
        ? Object.fromEntries(
            targetDbs.map((db) => [
              db,
              {
                database: db,
                initialInventoryCaptured: true,
                initialObjectCount: 0,
                ownershipComplete: true,
                incompleteReasons: [],
                tables: ['schema_migrations'],
                views: [],
                triggers: [],
                procedures: [],
                functions: [],
                events: [],
                totalTrackedObjects: 1,
                createdEvents: [{ type: 'TABLE', name: 'schema_migrations', phase: 'TestA' }],
              },
            ])
          )
        : undefined,
    cleanupVerified: true,
    serverVersion: '11.4.13-MariaDB-ubu2404',
    targetDatabases: targetDbs,
    createdDatabases: mode === 'LOCAL_DISPOSABLE' ? targetDbs : [],
    droppedDatabases: mode === 'LOCAL_DISPOSABLE' ? targetDbs : [],
    remainingDatabasesAfterCleanup: mode === 'LOCAL_DISPOSABLE' ? [] : undefined,
    cleanedDatabases: mode === 'PREPROVISIONED_CPANEL' ? targetDbs : [],
    preProvisionedDatabasesStillExist: mode === 'PREPROVISIONED_CPANEL' ? true : undefined,
    droppedObjectsCount: mode === 'PREPROVISIONED_CPANEL' ? 105 : 0,
    remainingObjectsAfterCleanup:
      mode === 'PREPROVISIONED_CPANEL'
        ? {
            newsycpt_test_fresh: 0,
            newsycpt_test_upgrade: 0,
            newsycpt_test_interrupt: 0,
          }
        : undefined,
    findings: [] as string[],
    testA_freshInstall: {
      status: 'PASSED',
      appliedCount: 25,
      statementsExecuted: 120,
      wdrStatusColumnType: 'varchar(48)',
      checksumVerified: true,
    },
    testB_existingUpgrade: {
      status: 'PASSED',
      pre025RecordsPreserved: true,
      preservedWalletCount: 1,
      preservedTransactionCount: 2,
      checksumVerified: true,
    },
    testC_interruptedRecovery: {
      status: 'PASSED',
      failedAtStatement: 5,
      haltedWithoutResumeFlag: true,
      recoveredWithAllowPartialResume: true,
      checksumVerified: true,
    },
    testD_repeatedAndChecksum: {
      status: 'PASSED',
      repeatNoOp: true,
      mismatchHalted: true,
    },
    testE_mariadbBehavior: {
      status: 'PASSED',
      strictSqlMode: 'STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION',
      reversalReconciliationStatusSupported: true,
      wdrStatusColumnType: 'varchar(48)',
    },
    testF_dataIntegrity: {
      status: 'PASSED',
      duplicateRaceLedgerRows: 1,
      rollbackCleanedIdempotencyRow: true,
      walletInvariantBalanced: true,
    },
  };
}

function makePassingCombinedReport() {
  const runtimeSubtests = Array.from({ length: 16 }, (_, idx) => ({
    id: `RTCFG-${String(idx + 1).padStart(2, '0')}`,
    category: 'RUNTIME_CONFIG_SECURITY',
    name: `Runtime config invariant ${idx + 1}`,
    status: 'PASSED' as const,
    passed: true,
    durationMs: 1,
    details: 'ok',
  }));
  const auditSubtests = REQUIRED_WALLET_AUDIT_IDS.map((id) => ({
    id,
    category: 'WALLET_SECURITY_AUDIT',
    name: `Wallet audit ${id}`,
    status: 'PASSED' as const,
    passed: true,
    durationMs: 5,
    details: 'ok',
  }));
  const baseResults = [
    {
      id: 'TEST-163',
      category: 'DB_MIGRATIONS',
      name: 'Live MariaDB 11.4.13 Migrations 014–025 Execution, V25 Hardening, Checksums, Foreign Keys & Idempotency Verified',
      status: 'PASSED' as const,
      passed: true,
      durationMs: 250,
      details: 'Executed V1-V13 + Migrations 014..025 cleanly on live MariaDB 11.4.13-MariaDB (aurum_m25_it_1); 25/25 checksums MATCH, V25 status/events VARCHAR(48) verified.',
    },
    {
      id: 'TEST-164',
      category: 'DB_MIGRATIONS',
      name: 'Checksums verified',
      status: 'PASSED' as const,
      passed: true,
      durationMs: 10,
      details: 'ok',
    },
  ];

  return buildCombinedTestReport({
    baseReport: {
      total: baseResults.length,
      passed: baseResults.length,
      failed: 0,
      notExecuted: 0,
      timestamp: new Date().toISOString(),
      isolationVerified: true,
      results: baseResults,
    },
    runtimeCfgSummary: {
      file: 'src/server/runtimeConfig.test.ts',
      tests: 16,
      pass: 16,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      subtests: runtimeSubtests,
    },
    walletAuditSummary: {
      file: 'src/server/walletSecurityAudit.test.ts',
      tests: 1,
      pass: 1,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      subtests: auditSubtests,
    },
    releaseGateSummary: {
      file: 'src/server/releaseGate.test.ts',
      tests: 6,
      pass: 6,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      subtests: [
        {
          id: 'RELGATE-01',
          category: 'RELEASE_PIPELINE_VERIFICATION',
          name: 'Gate summary self check',
          status: 'PASSED',
          passed: true,
          durationMs: 1,
          details: 'ok',
        },
      ],
    },
  });
}

test('RELGATE-01: parseTapOutput recognizes all required AUDIT tests and rejects skipped, failed, and missing tests', () => {
  const okSummary = parseTapOutput(makePassingTapOutput(), {
    file: 'src/server/walletSecurityAudit.test.ts',
    exitStatus: 0,
    idPrefix: 'AUDIT',
    category: 'WALLET_SECURITY_AUDIT',
    requiredIds: REQUIRED_WALLET_AUDIT_IDS,
  });
  assert.equal(okSummary.subtests.length, REQUIRED_WALLET_AUDIT_IDS.length);
  assert.ok(okSummary.subtests.every((s) => s.status === 'PASSED' && s.passed));

  const skippedTap = makePassingTapOutput()
    .replace('Verified scenario 3', 'Verified scenario 3 # SKIP incompatible runtime')
    .replace('# pass 1', '# pass 0')
    .replace('# skipped 0', '# skipped 1');
  const skippedSummary = parseTapOutput(skippedTap, {
    file: 'src/server/walletSecurityAudit.test.ts',
    exitStatus: 0,
    idPrefix: 'AUDIT',
    category: 'WALLET_SECURITY_AUDIT',
    requiredIds: REQUIRED_WALLET_AUDIT_IDS,
  });
  assert.equal(skippedSummary.skipped, 1);
  assert.equal(skippedSummary.subtests.find((s) => s.id === 'AUDIT-03')?.status, 'FAILED');

  const missingSummary = parseTapOutput(makePassingTapOutput(REQUIRED_WALLET_AUDIT_IDS.slice(0, 5)), {
    file: 'src/server/walletSecurityAudit.test.ts',
    exitStatus: 0,
    idPrefix: 'AUDIT',
    category: 'WALLET_SECURITY_AUDIT',
    requiredIds: REQUIRED_WALLET_AUDIT_IDS,
  });
  assert.equal(missingSummary.subtests.find((s) => s.id === 'AUDIT-06')?.status, 'FAILED');
  assert.equal(missingSummary.subtests.find((s) => s.id === 'AUDIT-07')?.status, 'FAILED');

  const failedSummary = parseTapOutput(
    makePassingTapOutput()
      .replace('ok 2 - AUDIT-02:', 'not ok 2 - AUDIT-02:')
      .replace('# pass 1', '# pass 0')
      .replace('# fail 0', '# fail 1'),
    {
      file: 'src/server/walletSecurityAudit.test.ts',
      exitStatus: 1,
      idPrefix: 'AUDIT',
      category: 'WALLET_SECURITY_AUDIT',
      requiredIds: REQUIRED_WALLET_AUDIT_IDS,
    }
  );
  assert.equal(failedSummary.fail, 1);
  assert.equal(failedSummary.subtests.find((s) => s.id === 'AUDIT-02')?.status, 'FAILED');
});

test('RELGATE-02: buildCombinedTestReport computes accurate un-double-counted JSON summaries', () => {
  const report = makePassingCombinedReport();
  assert.equal(report.total, 26);
  assert.equal(report.passed, 26);
  assert.equal(report.failed, 0);
  assert.equal(report.notExecuted, 0);
  assert.equal(report.walletAuditSummary.total, 7);
  assert.equal(report.walletAuditSummary.passed, 7);
  assert.equal(report.walletAuditSummary.failed, 0);

  const rawWithBanner = `[AURUM-BOOT] Initializing...\n${JSON.stringify(report, null, 2)}\n`;
  const parsed = parseTestRunnerJsonSummary(rawWithBanner);
  assert.equal(parsed.total, 26);

  const oneFailure = buildCombinedTestReport({
    baseReport: {
      total: 1,
      passed: 1,
      failed: 0,
      notExecuted: 0,
      timestamp: new Date().toISOString(),
      isolationVerified: true,
      results: [
        {
          id: 'TEST-163',
          category: 'DB_MIGRATIONS',
          name: 'Live MariaDB 11.4.13 Migrations 014–025 Execution',
          status: 'PASSED',
          passed: true,
          durationMs: 1,
          details: 'Migrations 014..025 cleanly on MariaDB 11.4.13-MariaDB',
        },
      ],
    },
    runtimeCfgSummary: {
      file: 'rt',
      tests: 1,
      pass: 1,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      subtests: [{ id: 'RTCFG-01', category: 'RT', name: 'ok', status: 'PASSED', passed: true, durationMs: 1, details: 'ok' }],
    },
    walletAuditSummary: {
      file: 'wa',
      tests: 1,
      pass: 0,
      fail: 1,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      subtests: [{ id: 'AUDIT-01', category: 'WA', name: 'fail', status: 'FAILED', passed: false, durationMs: 1, details: 'bad', error: 'err' }],
    },
    releaseGateSummary: { file: 'rg', tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, subtests: [] },
  });
  assert.equal(oneFailure.walletAuditSummary.failed, 1);
  assert.equal(oneFailure.failed, 1);
});

test('RELGATE-03: evaluateReleaseGate passes only when all required tests, TEST-163 V25, and Migration 025 MariaDB 11.4.13 verifier pass', () => {
  const report = makePassingCombinedReport();
  const m25 = makePassingMariadb025Report();
  const gate = evaluateReleaseGate(report, m25);
  assert.equal(gate.liveMariaDbVerified, true);
  assert.equal(gate.liveMariaDbVersion, '11.4.13-MariaDB-ubu2404');
  assert.equal(gate.migration025Verification.overallStatus, 'PASSED');
  assert.equal(gate.migration025Verification.cleanupVerified, true);
  assert.equal(gate.notExecuted, 0);
  assert.equal(isExactMariaDb11413Version('11.4.13-MariaDB'), true);
  assert.equal(isExactMariaDb11413Version('11.4.130-MariaDB'), false);
  assert.equal(isExactMariaDb11413Version('10.11.8-MariaDB'), false);
  assert.equal(isExactMariaDb11413Version('8.0.36'), false);
});

test('RELGATE-04: evaluateReleaseGate blocks release on failed, skipped, missing, or NOT_EXECUTED audit/TEST-163 stages', () => {
  const m25 = makePassingMariadb025Report();

  // 1. TEST-163 NOT_EXECUTED must block release
  const unexecutedMariaDb = makePassingCombinedReport();
  unexecutedMariaDb.notExecuted = 1;
  unexecutedMariaDb.passed -= 1;
  unexecutedMariaDb.results[0] = {
    ...unexecutedMariaDb.results[0],
    status: 'NOT_EXECUTED',
    passed: false,
    details: 'AURUM_MARIADB_TEST_HOST not configured',
  };
  assert.throws(() => evaluateReleaseGate(unexecutedMariaDb, m25), /verification incomplete or failed/i);

  // 2. Forged counters where TEST-163 is missing must still block release
  const missingMariaDb = makePassingCombinedReport();
  missingMariaDb.results = missingMariaDb.results.filter((r) => r.id !== 'TEST-163');
  missingMariaDb.total -= 1;
  missingMariaDb.passed -= 1;
  assert.throws(() => evaluateReleaseGate(missingMariaDb, m25), /TEST-163 was not executed or failed/i);

  // 3. Failed required wallet audit test must block release
  const failedAudit = makePassingCombinedReport();
  const idx05 = failedAudit.results.findIndex((r) => r.id === 'AUDIT-05');
  failedAudit.results[idx05] = { ...failedAudit.results[idx05], status: 'FAILED', passed: false };
  failedAudit.passed -= 1;
  failedAudit.failed += 1;
  failedAudit.walletAuditSummary.failed = 1;
  assert.throws(() => evaluateReleaseGate(failedAudit, m25), /verification incomplete or failed/i);

  // 4. Missing AUDIT-07 must block release even if totals were manipulated
  const missingAudit = makePassingCombinedReport();
  missingAudit.results = missingAudit.results.filter((r) => r.id !== 'AUDIT-07');
  missingAudit.total -= 1;
  missingAudit.passed -= 1;
  assert.throws(() => evaluateReleaseGate(missingAudit, m25), /AUDIT-07/i);

  // 5. Unexpected skip in walletAuditSummary must block release
  const skippedAudit = makePassingCombinedReport();
  skippedAudit.walletAuditSummary.skipped = 1;
  assert.throws(() => evaluateReleaseGate(skippedAudit, m25), /failures, skips, or missing tests/i);
});

test('RELGATE-05: evaluateReleaseGate rejects V22-only TEST-163, missing/failed/skipped Migration 025 results, and wrong MariaDB versions', () => {
  // 1. TEST-163 covering only V22 (must NOT satisfy Migration 025 gate)
  const v22OnlyReport = makePassingCombinedReport();
  v22OnlyReport.results[0] = {
    ...v22OnlyReport.results[0],
    name: 'Live MariaDB 11.4 Migrations 014 & 015 Execution, Checksums, Foreign Keys & Idempotency Verified',
    details: 'Executed V1-V13 + Migrations 014..022 cleanly on live MariaDB 11.4.13-MariaDB (aurum_m14_it_1); 22/22 checksums MATCH.',
  };
  assert.throws(
    () => evaluateReleaseGate(v22OnlyReport, makePassingMariadb025Report()),
    /TEST-163 result does not verify Migration 025/i
  );

  // 2. Missing Migration 025 verification result
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), undefined),
    /missing Migration 025 MariaDB 11\.4\.13 verification result/i
  );

  // 3. Failed Migration 025 MariaDB test (overall FAILED and sub-check failure / cleanup failure)
  const failedM25 = makePassingMariadb025Report();
  failedM25.overallStatus = 'FAILED';
  failedM25.findings = ['wallet_withdrawal_requests.status overflow errno=1406'];
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), failedM25),
    /Migration 025 MariaDB verifier failed/i
  );

  const partialSubFail = makePassingMariadb025Report();
  partialSubFail.testB_existingUpgrade.pre025RecordsPreserved = false;
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), partialSubFail),
    /testB_existingUpgrade/i
  );

  const dirtyCleanup = makePassingMariadb025Report();
  dirtyCleanup.droppedDatabases = ['aurum_p3_fresh_1'];
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), dirtyCleanup),
    /disposable MariaDB database cleanup verification failed/i
  );

  // 4. Skipped or unexecuted Migration 025 verification (including exit=2 missing creds parsed from subprocess)
  const blockedM25 = parseMariadb025Report(
    '[MARIADB-025-BLOCKED] Missing disposable MariaDB test credentials',
    2
  );
  assert.equal(blockedM25.overallStatus, 'NOT_EXECUTED');
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), blockedM25),
    /not executed, blocked, or skipped/i
  );

  const skippedM25 = { ...makePassingMariadb025Report(), status: 'SKIPPED' };
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), skippedM25),
    /not executed, blocked, or skipped/i
  );

  // 5. Incorrect MariaDB version (e.g., 10.11.8-MariaDB, 11.4.2-MariaDB, or MySQL 8.0.36)
  for (const badVer of ['10.11.8-MariaDB', '11.4.2-MariaDB', '8.0.36']) {
    const wrongVerM25 = makePassingMariadb025Report();
    wrongVerM25.serverVersion = badVer;
    assert.throws(
      () => evaluateReleaseGate(makePassingCombinedReport(), wrongVerM25),
      /incorrect database version/i
    );

    const wrongVerTest163 = makePassingCombinedReport();
    wrongVerTest163.results[0].details = `Executed V1-V13 + Migrations 014..025 cleanly on live MariaDB ${badVer}`;
    assert.throws(
      () => evaluateReleaseGate(wrongVerTest163, makePassingMariadb025Report()),
      /TEST-163 must verify MariaDB 11\.4\.13/i
    );
  }
});

test('RELGATE-06: verifyMariadb025Hardening config guard refuses production/staging databases, hosts, and users', () => {
  const baseEnv = {
    AURUM_ENV: 'test',
    NODE_ENV: 'test',
    AURUM_MARIADB_TEST_HOST: '127.0.0.1',
    AURUM_MARIADB_TEST_PORT: '3306',
    AURUM_MARIADB_TEST_USER: 'aurum_test_runner',
    AURUM_MARIADB_TEST_PASSWORD: 'test-only-password',
  };

  assert.deepEqual(validateDisposableMariaDbConfig(['--confirm-disposable'], baseEnv), {
    host: '127.0.0.1',
    port: 3306,
    user: 'aurum_test_runner',
    password: 'test-only-password',
  });

  // Blocks missing flag or missing credentials with exit code 2
  assert.throws(
    () => validateDisposableMariaDbConfig([], baseEnv),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 2
  );
  assert.throws(
    () => validateDisposableMariaDbConfig(['--confirm-disposable'], { AURUM_ENV: 'test', NODE_ENV: 'test' }),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 2
  );

  // Blocks production & staging databases, hosts, users, and runtime modes with exit code 3
  for (const unsafeEnv of [
    { ...baseEnv, MYSQL_DATABASE: 'newsycpt_paid' },
    { ...baseEnv, MYSQL_DATABASE: 'newsycpt_paidstaged' },
    { ...baseEnv, AURUM_MARIADB_TEST_DATABASE: 'newsycpt_paidstaged' },
    { ...baseEnv, AURUM_MARIADB_TEST_HOST: 'staging.aparthotel-aurum.com' },
    { ...baseEnv, AURUM_MARIADB_TEST_USER: 'newsycpt_admin' },
    { ...baseEnv, AURUM_MARIADB_TEST_USER: 'root' },
    { ...baseEnv, AURUM_ENV: 'production', NODE_ENV: 'production' },
    { ...baseEnv, AURUM_ENV: 'staging', NODE_ENV: 'production' },
  ]) {
    assert.throws(
      () => validateDisposableMariaDbConfig(['--confirm-disposable'], unsafeEnv),
      (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
    );
  }
});

test('RELGATE-07: cPanel-prefixed test usernames are allowed ONLY for approved test-user suffixes while privileged/prod users are rejected', () => {
  // Positive cases: legitimate cPanel-prefixed dedicated test usernames and local CI test users
  for (const validUser of [
    'newsycpt_test',
    'newsycpt_test025',
    'newsycpt_aurum_test',
    'newsycpt_m25_test_1',
    'newsycpt_verify_ci',
    'newsycpt_disposable_runner',
    'cpanelacct_test_01',
    'aurum_test_runner',
    'ci_test_runner',
  ]) {
    const res = validateMariaDbTestUsername(validUser, { AURUM_CPANEL_USER: 'newsycpt' });
    assert.equal(res.valid, true, `Expected '${validUser}' to be accepted, got: ${res.reason}`);
  }

  // Negative cases: privileged, production, staging, or unapproved cPanel suffixes (never trust cPanel prefix blindly)
  for (const invalidUser of [
    '',
    'root',
    'admin',
    'administrator',
    'master',
    'mysql',
    'mariadb',
    'mariadb.sys',
    'newsycpt',
    'newsycpt_admin',
    'newsycpt_root',
    'newsycpt_paid',
    'newsycpt_paidstaged',
    'newsycpt_prod',
    'newsycpt_staging',
    'newsycpt_live',
    'newsycpt_app',
    'newsycpt_user',
    'newsycpt_db',
    'newsycpt_test_prod',
    'newsycpt_test_admin',
    'newsycpt_staging_test',
    'aurum_user',
    'test_admin',
  ]) {
    const res = validateMariaDbTestUsername(invalidUser, {
      AURUM_CPANEL_USER: 'newsycpt',
      MYSQL_PROD_USER: 'newsycpt_paiduser',
    });
    assert.equal(res.valid, false, `Expected '${invalidUser}' to be rejected`);
  }

  // Also reject matching MYSQL_PROD_USER even if name looks test-like
  const matchProd = validateMariaDbTestUsername('newsycpt_test_special', {
    MYSQL_PROD_USER: 'newsycpt_test_special',
  });
  assert.equal(matchProd.valid, false);
});

test('RELGATE-08: Mode A vs Mode B explicit mode separation refuses silent switching, duplicates, and production-like DB names', () => {
  const cpanelEnvBase = {
    AURUM_ENV: 'test',
    NODE_ENV: 'test',
    AURUM_MARIADB_TEST_HOST: '127.0.0.1',
    AURUM_MARIADB_TEST_PORT: '3306',
    AURUM_MARIADB_TEST_USER: 'newsycpt_test',
    AURUM_MARIADB_TEST_PASSWORD: 'cpanel-test-password',
    AURUM_MARIADB_TEST_DB_FRESH: 'newsycpt_test_fresh',
    AURUM_MARIADB_TEST_DB_UPGRADE: 'newsycpt_test_upgrade',
    AURUM_MARIADB_TEST_DB_INTERRUPT: 'newsycpt_test_interrupt',
  };

  // Valid Mode B resolution with explicit mode + confirmation + cPanel test user + 3 distinct DBs
  const resolvedModeB = resolveMariaDbVerificationConfig(
    ['--mode=preprovisioned', '--confirm-preprovisioned-test-dbs'],
    cpanelEnvBase
  );
  assert.equal(resolvedModeB.mode, 'PREPROVISIONED_CPANEL');
  assert.equal(resolvedModeB.isCpanelPrefixedUser, true);
  assert.deepEqual(resolvedModeB.databases, {
    fresh: 'newsycpt_test_fresh',
    upgrade: 'newsycpt_test_upgrade',
    interrupt: 'newsycpt_test_interrupt',
  });

  // 1. Refuse silent mode switching: preprovisioned DB vars set without Mode B flags
  assert.throws(
    () => resolveMariaDbVerificationConfig([], cpanelEnvBase),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 2
  );
  assert.throws(
    () => resolveMariaDbVerificationConfig(['--confirm-disposable'], cpanelEnvBase),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
  );

  // 2. Refuse conflicting mode/confirmation flags
  assert.throws(
    () =>
      resolveMariaDbVerificationConfig(
        ['--mode=preprovisioned', '--confirm-disposable', '--confirm-preprovisioned-test-dbs'],
        cpanelEnvBase
      ),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
  );
  assert.throws(
    () =>
      resolveMariaDbVerificationConfig(
        ['--mode=local-disposable', '--confirm-preprovisioned-test-dbs'],
        { ...cpanelEnvBase, AURUM_MARIADB_TEST_MODE: 'preprovisioned' }
      ),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
  );

  // 3. Refuse missing one of the 3 Mode B databases
  assert.throws(
    () =>
      resolveMariaDbVerificationConfig(['--mode=preprovisioned', '--confirm-preprovisioned-test-dbs'], {
        ...cpanelEnvBase,
        AURUM_MARIADB_TEST_DB_INTERRUPT: '',
      }),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 2
  );

  // 4. Refuse duplicate Mode B databases (including case-insensitive duplicates)
  for (const dupEnv of [
    { ...cpanelEnvBase, AURUM_MARIADB_TEST_DB_UPGRADE: 'newsycpt_test_fresh' },
    { ...cpanelEnvBase, AURUM_MARIADB_TEST_DB_INTERRUPT: 'NEWSYCPT_TEST_UPGRADE' },
  ]) {
    assert.throws(
      () => resolveMariaDbVerificationConfig(['--mode=preprovisioned', '--confirm-preprovisioned-test-dbs'], dupEnv),
      (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
    );
  }

  // 5. Refuse production-like or non-test Mode B DB names
  for (const badDb of [
    'newsycpt_paid',
    'newsycpt_paidstaged',
    'aurum_production',
    'aurum_staging',
    'newsycpt_live_test',
    'newsycpt_customer_test',
    'newsycpt_app_db',
    'aurum',
  ]) {
    const check = validatePreProvisionedTestDbName(badDb, { MYSQL_DATABASE: 'aurum_custom_live' });
    assert.equal(check.valid, false, `Expected DB name '${badDb}' to be rejected`);
    assert.throws(
      () =>
        resolveMariaDbVerificationConfig(['--mode=preprovisioned', '--confirm-preprovisioned-test-dbs'], {
          ...cpanelEnvBase,
          AURUM_MARIADB_TEST_DB_FRESH: badDb,
        }),
      (err: unknown) => err instanceof MariaDbDisposableConfigError && err.exitCode === 3
    );
  }
});

test('RELGATE-09: Mode B enforces strict DB isolation, rejects non-empty DBs, and cleans objects without dropping DB', async () => {
  const modeBEnv = {
    AURUM_MARIADB_TEST_DB_FRESH: 'newsycpt_test_fresh',
    AURUM_MARIADB_TEST_DB_UPGRADE: 'newsycpt_test_upgrade',
    AURUM_MARIADB_TEST_DB_INTERRUPT: 'newsycpt_test_interrupt',
  };

  // 1. Non-empty DB must block before verification starts (even with valid isolation grants)
  const nonEmptyConn: SqlQueryable = {
    async query(sql: string) {
      if (sql.includes('SELECT DATABASE()')) return [[{ db_name: 'newsycpt_test_fresh' }], []];
      if (sql.includes('SHOW GRANTS')) {
        return [
          [
            { 'Grants for newsycpt_test@localhost': "GRANT USAGE ON *.* TO 'newsycpt_test'@'localhost'" },
            { 'Grants for newsycpt_test@localhost': "GRANT ALL PRIVILEGES ON `newsycpt\\_test\\_fresh`.* TO 'newsycpt_test'@'localhost'" },
          ],
          [],
        ];
      }
      if (sql.includes('information_schema.TABLES')) {
        return [[{ TABLE_NAME: 'existing_customer_rows', TABLE_TYPE: 'BASE TABLE' }], []];
      }
      return [[], []];
    },
  };
  await assert.rejects(
    () => assertPreProvisionedDatabaseEmpty(nonEmptyConn, 'newsycpt_test_fresh', modeBEnv),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'BLOCKED'
  );

  // 2. Connection database mismatch or missing isolation grants must fail closed
  const mismatchConn: SqlQueryable = {
    async query(sql: string) {
      if (sql.includes('SELECT DATABASE()')) return [[{ db_name: 'newsycpt_paid' }], []];
      return [[], []];
    },
  };
  await assert.rejects(
    () => assertPreProvisionedDatabaseEmpty(mismatchConn, 'newsycpt_test_fresh', modeBEnv),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'FAILED'
  );

  const prodGrantConn: SqlQueryable = {
    async query(sql: string) {
      if (sql.includes('SELECT DATABASE()')) return [[{ db_name: 'newsycpt_test_fresh' }], []];
      if (sql.includes('SHOW GRANTS')) {
        return [
          [
            { 'Grants for newsycpt_test@localhost': "GRANT ALL PRIVILEGES ON `newsycpt_paid`.* TO 'newsycpt_test'@'localhost'" },
          ],
          [],
        ];
      }
      return [[], []];
    },
  };
  await assert.rejects(
    () => assertModeBDatabaseIsolation(prodGrantConn, 'newsycpt_test_fresh', modeBEnv),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'FAILED'
  );

  const globalGrantConn: SqlQueryable = {
    async query(sql: string) {
      if (sql.includes('SELECT DATABASE()')) return [[{ db_name: 'newsycpt_test_fresh' }], []];
      if (sql.includes('SHOW GRANTS')) {
        return [
          [
            { 'Grants for newsycpt_test@localhost': "GRANT ALL PRIVILEGES ON *.* TO 'newsycpt_test'@'localhost'" },
          ],
          [],
        ];
      }
      return [[], []];
    },
  };
  await assert.rejects(
    () => assertModeBDatabaseIsolation(globalGrantConn, 'newsycpt_test_fresh', modeBEnv),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'FAILED'
  );

  // 3. Successful Mode B object cleanup drops only positively owned objects inside test DB, never executes DROP DATABASE
  const executedSql: string[] = [];
  let objectsCleared = false;
  const cleanupConn: SqlQueryable = {
    async query(sql: string) {
      executedSql.push(sql);
      if (sql.includes('SELECT @@SESSION.FOREIGN_KEY_CHECKS')) return [[{ fk_checks: 1 }], []];
      if (sql.includes('DROP TABLE IF EXISTS `newsycpt_test_fresh`.`schema_migrations`')) {
        objectsCleared = true;
        return [[], []];
      }
      if (sql.includes('information_schema.TABLES')) {
        return [objectsCleared ? [] : [{ TABLE_NAME: 'schema_migrations', TABLE_TYPE: 'BASE TABLE' }], []];
      }
      if (sql.includes('information_schema.TRIGGERS')) return [[], []];
      if (sql.includes('information_schema.ROUTINES')) return [[], []];
      if (sql.includes('information_schema.EVENTS')) return [[], []];
      if (sql.includes('information_schema.SCHEMATA')) {
        return [[{ SCHEMA_NAME: 'newsycpt_test_fresh' }], []];
      }
      return [[], []];
    },
  };
  const emptyInv: DatabaseObjectInventory = {
    tables: [],
    views: [],
    triggers: [],
    procedures: [],
    functions: [],
    routines: [],
    events: [],
    totalObjects: 0,
  };
  const tracker = createModeBOwnershipTracker('newsycpt_test_fresh', emptyInv);
  tracker.recordExecutedDdl('CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(100) PRIMARY KEY)', 'TestA');
  const cleanRes = await cleanupPreProvisionedDatabaseObjects(
    cleanupConn,
    'newsycpt_test_fresh',
    new Set(['newsycpt_test_fresh', 'newsycpt_test_upgrade', 'newsycpt_test_interrupt']),
    tracker.toInventory()
  );
  assert.equal(cleanRes.cleanupPassed, true);
  assert.equal(cleanRes.droppedTables.length, 1);
  assert.equal(cleanRes.remainingObjectsCount, 0);
  assert.equal(cleanRes.databaseStillExists, true);
  assert.equal(cleanRes.sessionStateRestored, true);
  assert.ok(!executedSql.some((s) => /DROP\s+DATABASE/i.test(s)), 'Mode B cleanup must NEVER run DROP DATABASE');
});

test('RELGATE-10: evaluateReleaseGate supports Mode B cleanup and blocks failed cleanup, mode mismatch, and missing 025', () => {
  // Valid Mode B report passes without falsely claiming databases were dropped
  const modeBCombined = makePassingCombinedReport();
  modeBCombined.results[0].details =
    'Executed V1–V25 cleanly on live MariaDB 11.4.13-MariaDB [verificationMode=PREPROVISIONED_CPANEL]; cleanupVerified=true.';
  const modeBM25 = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  const gateB = evaluateReleaseGate(modeBCombined, modeBM25);
  assert.equal(gateB.verificationMode, 'PREPROVISIONED_CPANEL');
  assert.equal(gateB.migration025Verification.droppedDatabases.length, 0);
  assert.equal(gateB.migration025Verification.preProvisionedDatabasesStillExist, true);

  // Mode B claiming databases were dropped must fail release gate
  const falseDropModeB = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  falseDropModeB.droppedDatabases = ['newsycpt_test_fresh'];
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, falseDropModeB),
    /pre-provisioned cPanel MariaDB object cleanup verification failed/i
  );

  // Mode B with leftover objects blocks release
  const leftoverObjModeB = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  leftoverObjModeB.remainingObjectsAfterCleanup!.newsycpt_test_upgrade = 2;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, leftoverObjModeB),
    /pre-provisioned cPanel MariaDB object cleanup verification failed/i
  );

  // Mode B where database vanished blocks release
  const missingDbModeB = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  missingDbModeB.preProvisionedDatabasesStillExist = false;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, missingDbModeB),
    /pre-provisioned cPanel MariaDB object cleanup verification failed/i
  );

  // Mode mismatch between TEST-163 and verifier blocks release
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, makePassingMariadb025Report('LOCAL_DISPOSABLE')),
    /verificationMode mismatch/i
  );

  // Missing Migration 025 verification (order=24 or wrong targetMigration) blocks release
  const missing025 = makePassingMariadb025Report('LOCAL_DISPOSABLE');
  missing025.migrationOrderVerified = 24;
  assert.throws(
    () => evaluateReleaseGate(makePassingCombinedReport(), missing025),
    /did not confirm target migration 025/i
  );
});

test('RELGATE-11: assessReleaseGateStatus distinguishes PASSED, FAILED, BLOCKED, NOT_EXECUTED and rejects synthetic reports', () => {
  // PASSED
  const passRes = assessReleaseGateStatus(makePassingCombinedReport(), makePassingMariadb025Report('LOCAL_DISPOSABLE'));
  assert.equal(passRes.gateStatus, 'PASSED');

  // NOT_EXECUTED (missing credentials / test not executed)
  const notExecM25 = parseMariadb025Report('[MARIADB-025-BLOCKED] Missing disposable MariaDB test credentials', 2);
  const notExecRes = assessReleaseGateStatus(makePassingCombinedReport(), notExecM25);
  assert.equal(notExecRes.gateStatus, 'NOT_EXECUTED');

  // BLOCKED (policy/privilege/non-empty DB block)
  const blockedM25 = parseMariadb025Report(
    '[MARIADB-025-BLOCKED] Pre-provisioned test database newsycpt_test_fresh is NOT empty before verification',
    2
  );
  const blockedRes = assessReleaseGateStatus(makePassingCombinedReport(), blockedM25);
  assert.equal(blockedRes.gateStatus, 'BLOCKED');

  // FAILED (verifier error)
  const failedM25 = makePassingMariadb025Report('LOCAL_DISPOSABLE');
  failedM25.overallStatus = 'FAILED';
  const failedRes = assessReleaseGateStatus(makePassingCombinedReport(), failedM25);
  assert.equal(failedRes.gateStatus, 'FAILED');

  // Reject synthetic / mocked / simulated / dry-run reports
  for (const synthPatch of [
    { synthetic: true },
    { simulated: true },
    { mock: true },
    { dryRun: true },
    { reportSource: 'SYNTHETIC_REPORT' },
    { serverVersion: '11.4.13-MariaDB-mock' },
  ]) {
    const synthM25 = { ...makePassingMariadb025Report('LOCAL_DISPOSABLE'), ...synthPatch };
    const synthGate = assessReleaseGateStatus(makePassingCombinedReport(), synthM25);
    assert.equal(synthGate.gateStatus, 'FAILED');
    assert.match(synthGate.reason, /synthetic, simulated, mocked, or dry-run/i);
  }
});

test('RELGATE-12: Node.js 20.20.2 compatibility invariants hold across package manifests, CJS entrypoints, and production build target', () => {
  const root = process.cwd();
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'commonjs');
  assert.ok(String(pkg.engines?.node || '').includes('>=20.19.0'), 'Expected engines.node >=20.19.0 for Node 20.20.2');
  assert.ok(String(pkg.scripts?.['build:server'] || '').includes('--target=node20'));
  assert.ok(String(pkg.scripts?.['build:server'] || '').includes('--format=cjs'));

  // app.js and migrate.js must be valid CJS JavaScript parseable under Node 20 without ESM imports or node:sqlite
  for (const entryFile of ['app.js', 'migrate.js']) {
    const src = fs.readFileSync(path.join(root, entryFile), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: entryFile }));
    assert.ok(!/node:sqlite/.test(src), `${entryFile} must never reference node:sqlite`);
  }

  // Runtime server modules (excluding tests) must never statically import node:sqlite
  const runtimeServerFiles = ['server.ts', 'src/server/db.ts', 'src/server/dbMysql.ts', 'src/server/mariadb025Verifier.ts'];
  for (const relPath of runtimeServerFiles) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8');
    assert.ok(
      !/^\s*import\s+[^'"]*['"]node:sqlite['"]/m.test(src),
      `${relPath} must not statically import node:sqlite (unsupported on Node 20.20.2)`
    );
  }
});

test('RELGATE-13: Strict Mode B grant isolation accepts exact 3-DB grants and rejects unrelated/wildcard/table/routine/role/uninspectable grants', async () => {
  const modeBEnv = {
    AURUM_MARIADB_TEST_DB_FRESH: 'newsycpt_test_fresh',
    AURUM_MARIADB_TEST_DB_UPGRADE: 'newsycpt_test_upgrade',
    AURUM_MARIADB_TEST_DB_INTERRUPT: 'newsycpt_test_interrupt',
  };

  function makeGrantConn(opts: {
    activeDb?: string | null;
    showGrantsCurrentUser?: string[] | Error;
    showGrantsEffective?: string[] | Error;
    roleGrantsMap?: Record<string, string[] | Error>;
    applicableRoles?: string[] | Error;
    userPrivileges?: Array<{ PRIVILEGE_TYPE: string }>;
    schemaPrivileges?: Array<{ TABLE_SCHEMA: string; PRIVILEGE_TYPE: string }> | Error;
    tablePrivileges?: Array<{ TABLE_SCHEMA: string; TABLE_NAME: string; PRIVILEGE_TYPE: string }>;
    columnPrivileges?: Array<{ TABLE_SCHEMA: string; TABLE_NAME: string; COLUMN_NAME: string; PRIVILEGE_TYPE: string }>;
    currentRole?: string;
  }): SqlQueryable {
    return {
      async query(sql: string) {
        if (sql.includes('SELECT DATABASE()')) {
          return [[{ db_name: opts.activeDb === undefined ? 'newsycpt_test_fresh' : opts.activeDb }], []];
        }
        if (sql.includes('SELECT CURRENT_USER()')) {
          return [[{ cur_user: 'newsycpt_test@localhost', cur_role: opts.currentRole || 'NONE' }], []];
        }
        if (sql.startsWith('SHOW GRANTS FOR CURRENT_USER() USING ')) {
          const m = /USING\s+`([^`]+)`/i.exec(sql);
          const rName = m ? m[1] : '';
          const entry = opts.roleGrantsMap?.[rName];
          if (entry instanceof Error) throw entry;
          if (!entry) return [[], []];
          return [entry.map((g) => ({ [`Grants for ${rName}`]: g })), []];
        }
        if (sql.startsWith('SHOW GRANTS FOR `')) {
          const m = /SHOW GRANTS FOR `([^`]+)`/i.exec(sql);
          const rName = m ? m[1] : '';
          const entry = opts.roleGrantsMap?.[rName];
          if (entry instanceof Error) throw entry;
          if (!entry) return [[], []];
          return [entry.map((g) => ({ [`Grants for ${rName}`]: g })), []];
        }
        if (sql === 'SHOW GRANTS FOR CURRENT_USER()') {
          if (opts.showGrantsCurrentUser instanceof Error) throw opts.showGrantsCurrentUser;
          const lines = opts.showGrantsCurrentUser || [];
          return [lines.map((g) => ({ 'Grants for newsycpt_test@localhost': g })), []];
        }
        if (sql === 'SHOW GRANTS') {
          if (opts.showGrantsEffective instanceof Error) throw opts.showGrantsEffective;
          const lines = opts.showGrantsEffective ?? (Array.isArray(opts.showGrantsCurrentUser) ? opts.showGrantsCurrentUser : []);
          return [lines.map((g) => ({ 'Grants for newsycpt_test@localhost': g })), []];
        }
        if (sql.includes('information_schema.APPLICABLE_ROLES')) {
          if (opts.applicableRoles instanceof Error) throw opts.applicableRoles;
          return [(opts.applicableRoles || []).map((r) => ({ ROLE_NAME: r })), []];
        }
        if (sql.includes('information_schema.USER_PRIVILEGES')) {
          return [(opts.userPrivileges || []).map((r) => r), []];
        }
        if (sql.includes('information_schema.SCHEMA_PRIVILEGES')) {
          if (opts.schemaPrivileges instanceof Error) throw opts.schemaPrivileges;
          return [(opts.schemaPrivileges || []).map((r) => r), []];
        }
        if (sql.includes('information_schema.TABLE_PRIVILEGES')) {
          return [(opts.tablePrivileges || []).map((r) => r), []];
        }
        if (sql.includes('information_schema.COLUMN_PRIVILEGES')) {
          return [(opts.columnPrivileges || []).map((r) => r), []];
        }
        return [[], []];
      },
    };
  }

  // 1. Correct three-database grants (including MariaDB `\_` escaped formatting) are accepted
  const validGrants = [
    "GRANT USAGE ON *.* TO `newsycpt_test`@`localhost` IDENTIFIED BY PASSWORD '*SECRET_HASH_MUST_BE_REDACTED'",
    "GRANT ALL PRIVILEGES ON `newsycpt\\_test\\_fresh`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt\\_test\\_upgrade`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt\\_test\\_interrupt`.* TO `newsycpt_test`@`localhost`",
  ];
  const okReport = await assertModeBDatabaseIsolation(
    makeGrantConn({ showGrantsCurrentUser: validGrants }),
    'newsycpt_test_fresh',
    modeBEnv
  );
  assert.equal(okReport.isolated, true);
  assert.deepEqual(okReport.approvedDatabases, [
    'newsycpt_test_fresh',
    'newsycpt_test_upgrade',
    'newsycpt_test_interrupt',
  ]);

  // 1B. Exact database grant with NO underscores (e.g., aurumtestfresh) parses cleanly with zero wildcards,
  // while Mode B's strict naming policy still requires an explicit test-only convention (e.g. _test_)
  const pNoUnderscore = parseMariaDbSchemaPattern('aurumtestfresh');
  assert.equal(pNoUnderscore.hasWildcard, false);
  assert.equal(pNoUnderscore.hasWildcardUnderscore, false);
  assert.equal(pNoUnderscore.hasEscapedLiteralUnderscore, false);
  assert.equal(pNoUnderscore.normalized, 'aurumtestfresh');

  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          activeDb: 'aurumtestfresh',
          showGrantsCurrentUser: [
            "GRANT USAGE ON *.* TO `newsycpt_test`@`localhost`",
            "GRANT ALL PRIVILEGES ON `aurumtestfresh`.* TO `newsycpt_test`@`localhost`",
            "GRANT ALL PRIVILEGES ON `aurumtestupgrade`.* TO `newsycpt_test`@`localhost`",
            "GRANT ALL PRIVILEGES ON `aurumtestinterrupt`.* TO `newsycpt_test`@`localhost`",
          ],
        }),
        'aurumtestfresh',
        {
          AURUM_MARIADB_TEST_DB_FRESH: 'aurumtestfresh',
          AURUM_MARIADB_TEST_DB_UPGRADE: 'aurumtestupgrade',
          AURUM_MARIADB_TEST_DB_INTERRUPT: 'aurumtestinterrupt',
        }
      ),
    /strict test-only naming convention/i
  );

  // 1C. Direct parser tests: escaped literal underscores vs unescaped wildcards, %, \\_, trailing escape
  const pLiteral = parseMariaDbSchemaPattern('newsycpt\\_test\\_fresh');
  assert.equal(pLiteral.hasWildcard, false);
  assert.equal(pLiteral.hasEscapedLiteralUnderscore, true);
  assert.equal(pLiteral.hasWildcardUnderscore, false);
  assert.equal(pLiteral.normalized, 'newsycpt_test_fresh');

  const pUnescaped = parseMariaDbSchemaPattern('newsycpt_test_fresh');
  assert.equal(pUnescaped.hasWildcard, true);
  assert.equal(pUnescaped.hasWildcardUnderscore, true);

  const pMixed = parseMariaDbSchemaPattern('newsycpt\\_test_fresh');
  assert.equal(pMixed.hasWildcard, true);
  assert.equal(pMixed.hasEscapedLiteralUnderscore, true);
  assert.equal(pMixed.hasWildcardUnderscore, true);

  const pEscapedBackslashThenUnderscore = parseMariaDbSchemaPattern('newsycpt\\\\_test\\\\_fresh');
  assert.equal(pEscapedBackslashThenUnderscore.hasWildcard, true);
  assert.equal(pEscapedBackslashThenUnderscore.hasWildcardUnderscore, true);

  const pPercent = parseMariaDbSchemaPattern('newsycpt\\_test%');
  assert.equal(pPercent.hasWildcard, true);
  assert.equal(pPercent.hasPercentWildcard, true);

  const pDangling = parseMariaDbSchemaPattern('newsycpt\\_test\\');
  assert.equal(pDangling.hasTrailingOrDanglingEscape, true);

  // 2. Grant to an unrelated database is rejected (via SHOW GRANTS and via SCHEMA_PRIVILEGES)
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: [
            ...validGrants,
            "GRANT SELECT ON `analytics\\_warehouse`.* TO `newsycpt_test`@`localhost`",
          ],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /DATABASE_OUTSIDE_ALLOWLIST/i.test(err.message)
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          schemaPrivileges: [{ TABLE_SCHEMA: 'unrelated_cpanel_db', PRIVILEGE_TYPE: 'SELECT' }],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      (/DATABASE_OUTSIDE_ALLOWLIST/i.test(err.message) || /WILDCARD_GRANTS/i.test(err.message))
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          schemaPrivileges: [{ TABLE_SCHEMA: 'analytics', PRIVILEGE_TYPE: 'SELECT' }],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /DATABASE_OUTSIDE_ALLOWLIST/i.test(err.message)
  );

  // 3. Grant to production database is rejected
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: [
            ...validGrants,
            "GRANT SELECT ON `newsycpt\\_paid`.* TO `newsycpt_test`@`localhost`",
          ],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /PROTECTED_DATABASE_GRANT/i.test(err.message)
  );

  // 4. Global privileges (or WITH GRANT OPTION) are rejected
  for (const badGlobal of [
    "GRANT SELECT, SHOW DATABASES ON *.* TO `newsycpt_test`@`localhost`",
    "GRANT USAGE ON *.* TO `newsycpt_test`@`localhost` WITH GRANT OPTION",
  ]) {
    await assert.rejects(
      () =>
        assertModeBDatabaseIsolation(
          makeGrantConn({ showGrantsCurrentUser: [badGlobal, validGrants[1]] }),
          'newsycpt_test_fresh',
          modeBEnv
        ),
      (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'FAILED'
    );
  }

  // 5. Wildcard database grants are rejected even when SCHEMA_PRIVILEGES is empty (future schemas matched by wildcard)
  for (const wildcardLine of [
    "GRANT ALL PRIVILEGES ON `newsycpt\\_%`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt_test_%`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt_test_fresh`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt\\_test_fresh`.* TO `newsycpt_test`@`localhost`",
    "GRANT ALL PRIVILEGES ON `newsycpt\\\\_test\\\\_fresh`.* TO `newsycpt_test`@`localhost`",
    "GRANT SELECT ON `%`.* TO `newsycpt_test`@`localhost`",
    "GRANT SELECT ON `newsycpt\\_*`.* TO `newsycpt_test`@`localhost`",
    "GRANT SELECT ON `newsycpt\\_test?`.* TO `newsycpt_test`@`localhost`",
  ]) {
    await assert.rejects(
      () =>
        assertModeBDatabaseIsolation(
          makeGrantConn({ showGrantsCurrentUser: [validGrants[0], wildcardLine], schemaPrivileges: [] }),
          'newsycpt_test_fresh',
          modeBEnv
        ),
      (err: unknown) =>
        err instanceof MariaDbDisposableConfigError &&
        err.verifierStatus === 'FAILED' &&
        /WILDCARD_GRANTS/i.test(err.message)
    );
  }
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          schemaPrivileges: [{ TABLE_SCHEMA: 'newsycpt_test_fresh', PRIVILEGE_TYPE: 'SELECT' }],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /WILDCARD_GRANTS/i.test(err.message)
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: [
            validGrants[0],
            "GRANT ALL PRIVILEGES ON `newsycpt\\_test\\`.* TO `newsycpt_test`@`localhost`",
          ],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'BLOCKED' &&
      /UNINSPECTABLE_GRANTS/i.test(err.message)
  );

  // 6. Unexpected table-level and column-level privileges are rejected
  for (const tblLine of [
    "GRANT SELECT ON `other_db`.`wallets` TO `newsycpt_test`@`localhost`",
    "GRANT SELECT ON `newsycpt_test_fresh`.`unexpected_table` TO `newsycpt_test`@`localhost`",
    "GRANT SELECT (`email`) ON `newsycpt_test_fresh`.`users` TO `newsycpt_test`@`localhost`",
  ]) {
    await assert.rejects(
      () =>
        assertModeBDatabaseIsolation(
          makeGrantConn({ showGrantsCurrentUser: [...validGrants, tblLine] }),
          'newsycpt_test_fresh',
          modeBEnv
        ),
      (err: unknown) =>
        err instanceof MariaDbDisposableConfigError &&
        err.verifierStatus === 'FAILED' &&
        /(TABLE_GRANTS|COLUMN_GRANTS)/i.test(err.message)
    );
  }
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          tablePrivileges: [{ TABLE_SCHEMA: 'newsycpt_test_fresh', TABLE_NAME: 'stray_tbl', PRIVILEGE_TYPE: 'SELECT' }],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'FAILED'
  );

  // 7. Unexpected routine-level privileges are rejected
  for (const routineLine of [
    "GRANT EXECUTE ON PROCEDURE `other_db`.`sp_transfer` TO `newsycpt_test`@`localhost`",
    "GRANT EXECUTE ON FUNCTION `newsycpt_test_fresh`.`fn_helper` TO `newsycpt_test`@`localhost`",
  ]) {
    await assert.rejects(
      () =>
        assertModeBDatabaseIsolation(
          makeGrantConn({ showGrantsCurrentUser: [...validGrants, routineLine] }),
          'newsycpt_test_fresh',
          modeBEnv
        ),
      (err: unknown) =>
        err instanceof MariaDbDisposableConfigError &&
        err.verifierStatus === 'FAILED' &&
        /ROUTINE_GRANTS/i.test(err.message)
    );
  }

  // 8. Role-derived privileges outside the allowlist (and uninspectable roles) are rejected
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: [...validGrants, "GRANT `audit_reader` TO `newsycpt_test`@`localhost`"],
          roleGrantsMap: {
            audit_reader: ["GRANT SELECT ON `newsycpt\\_paid`.* TO `audit_reader`"],
          },
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /INHERITED_ROLE_GRANTS/i.test(err.message)
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          applicableRoles: ['opaque_cpanel_role'],
          roleGrantsMap: {
            opaque_cpanel_role: new Error('ER_SPECIFIC_ACCESS_DENIED_ERROR'),
          },
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'BLOCKED' &&
      /ROLE_GRANTS/i.test(err.message)
  );

  // 9. Uninspectable grants and restricted metadata fail closed without leaking passwords
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({ showGrantsCurrentUser: new Error('Access denied; password=SUPER_SECRET') }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'BLOCKED'
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: validGrants,
          schemaPrivileges: new Error('SELECT command denied on SCHEMA_PRIVILEGES'),
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) => err instanceof MariaDbDisposableConfigError && err.verifierStatus === 'BLOCKED'
  );
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({
          showGrantsCurrentUser: [
            "GRANT UNRECOGNIZED WEIRD PRIVILEGE CLAUSE IDENTIFIED BY PASSWORD 'TOP_SECRET_HASH'",
            ...validGrants,
          ],
        }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'BLOCKED' &&
      !err.message.includes('TOP_SECRET_HASH')
  );

  // 10. Database connection mismatch fails closed
  await assert.rejects(
    () =>
      assertModeBDatabaseIsolation(
        makeGrantConn({ activeDb: 'newsycpt_test_upgrade', showGrantsCurrentUser: validGrants }),
        'newsycpt_test_fresh',
        modeBEnv
      ),
    (err: unknown) =>
      err instanceof MariaDbDisposableConfigError &&
      err.verifierStatus === 'FAILED' &&
      /Connection database mismatch/i.test(err.message)
  );
});

test('RELGATE-14: Mode B ownership cleanup removes ONLY verifier-owned objects, preserves unexpected objects of every type, checks DB existence, and restores session settings', async () => {
  const dbName = 'newsycpt_test_fresh';
  const allowedSet = new Set(['newsycpt_test_fresh', 'newsycpt_test_upgrade', 'newsycpt_test_interrupt']);
  const emptyInv: DatabaseObjectInventory = {
    tables: [],
    views: [],
    triggers: [],
    procedures: [],
    functions: [],
    routines: [],
    events: [],
    totalObjects: 0,
  };

  function createStatefulDbConn(opts?: {
    dropThrowsOnTable?: string;
    hideDbAfterCleanup?: boolean;
    failFkRestore?: boolean;
    ignoreFkRestoreValue?: boolean;
  }) {
    const state = {
      tables: new Set<string>(),
      views: new Set<string>(),
      triggers: new Set<string>(),
      procedures: new Set<string>(),
      functions: new Set<string>(),
      events: new Set<string>(),
      fkChecks: 1,
      dbExists: true,
    };
    const executedSql: string[] = [];

    const conn: SqlQueryable = {
      async query(sql: string) {
        executedSql.push(sql);
        if (sql.includes('SELECT @@SESSION.FOREIGN_KEY_CHECKS')) {
          return [[{ fk_checks: state.fkChecks }], []];
        }
        if (sql.startsWith('SET FOREIGN_KEY_CHECKS = 0')) {
          state.fkChecks = 0;
          return [[], []];
        }
        if (sql.startsWith('SET FOREIGN_KEY_CHECKS = 1')) {
          if (opts?.failFkRestore) {
            throw new Error('Simulated session FOREIGN_KEY_CHECKS restore failure');
          }
          if (!opts?.ignoreFkRestoreValue) {
            state.fkChecks = 1;
          }
          return [[], []];
        }
        if (sql.includes('information_schema.TABLES')) {
          const rows = [
            ...[...state.tables].map((t) => ({ TABLE_NAME: t, TABLE_TYPE: 'BASE TABLE' })),
            ...[...state.views].map((v) => ({ TABLE_NAME: v, TABLE_TYPE: 'VIEW' })),
          ];
          return [rows, []];
        }
        if (sql.includes('information_schema.TRIGGERS')) {
          return [[...[...state.triggers].map((t) => ({ TRIGGER_NAME: t }))], []];
        }
        if (sql.includes('information_schema.ROUTINES')) {
          const rows = [
            ...[...state.procedures].map((p) => ({ ROUTINE_NAME: p, ROUTINE_TYPE: 'PROCEDURE' })),
            ...[...state.functions].map((f) => ({ ROUTINE_NAME: f, ROUTINE_TYPE: 'FUNCTION' })),
          ];
          return [rows, []];
        }
        if (sql.includes('information_schema.EVENTS')) {
          return [[...[...state.events].map((e) => ({ EVENT_NAME: e }))], []];
        }
        if (sql.includes('information_schema.SCHEMATA')) {
          return [state.dbExists ? [{ SCHEMA_NAME: dbName }] : [], []];
        }

        const dropMatch = /^DROP\s+(TABLE|VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT)\s+IF EXISTS\s+`([^`]+)`\.`([^`]+)`/i.exec(sql);
        if (dropMatch) {
          const kind = dropMatch[1].toUpperCase();
          const name = dropMatch[3];
          if (opts?.dropThrowsOnTable && kind === 'TABLE' && name === opts.dropThrowsOnTable) {
            throw new Error(`Simulated DROP failure on ${name}`);
          }
          if (kind === 'TABLE') state.tables.delete(name);
          if (kind === 'VIEW') state.views.delete(name);
          if (kind === 'TRIGGER') state.triggers.delete(name);
          if (kind === 'PROCEDURE') state.procedures.delete(name);
          if (kind === 'FUNCTION') state.functions.delete(name);
          if (kind === 'EVENT') state.events.delete(name);
          if (opts?.hideDbAfterCleanup) state.dbExists = false;
          return [[], []];
        }

        return [[], []];
      },
    };

    return { conn, state, executedSql };
  }

  // Clean Mode B cleanup removes all 6 verifier-owned object types and passes when 0 unexpected objects exist
  {
    const { conn, state, executedSql } = createStatefulDbConn();
    const tracker = createModeBOwnershipTracker(dbName, emptyInv);
    tracker.recordExecutedDdl('CREATE TABLE IF NOT EXISTS `v_tbl` (id INT PRIMARY KEY)', 'TestPhase');
    tracker.recordExecutedDdl("CREATE DEFINER = 'test'@'localhost' VIEW `v_view` AS SELECT 1", 'TestPhase');
    tracker.recordExecutedDdl('CREATE TRIGGER `v_trig` BEFORE INSERT ON `v_tbl` FOR EACH ROW BEGIN END', 'TestPhase');
    tracker.recordExecutedDdl('CREATE PROCEDURE `v_proc`() BEGIN SELECT 1; END', 'TestPhase');
    tracker.recordExecutedDdl('CREATE AGGREGATE FUNCTION `v_fn`() RETURNS INT RETURN 1', 'TestPhase');
    tracker.recordExecutedDdl('CREATE EVENT `v_evt` ON SCHEDULE AT CURRENT_TIMESTAMP DO SELECT 1', 'TestPhase');

    state.tables.add('v_tbl');
    state.views.add('v_view');
    state.triggers.add('v_trig');
    state.procedures.add('v_proc');
    state.functions.add('v_fn');
    state.events.add('v_evt');

    const okClean = await cleanupPreProvisionedDatabaseObjects(conn, dbName, allowedSet, tracker.toInventory());
    assert.equal(okClean.cleanupPassed, true);
    assert.equal(okClean.droppedObjectsCount, 6);
    assert.equal(okClean.remainingObjectsCount, 0);
    assert.equal(okClean.sessionStateRestored, true);
    assert.equal(okClean.databaseStillExists, true);
    assert.equal(state.fkChecks, 1);
    assert.ok(!executedSql.some((s) => /DROP\s+(?:DATABASE|SCHEMA)/i.test(s)));
  }

  // Important required scenario + all unexpected object categories:
  // Verifier creates known objects across all 6 object types, while unexpected objects
  // of every type (table, view, trigger, procedure, function, event) appear during verification.
  {
    const { conn, state, executedSql } = createStatefulDbConn();
    const tracker = createModeBOwnershipTracker(dbName, emptyInv);

    // Track known verifier-created objects via executed DDL
    tracker.recordExecutedDdl('CREATE TABLE IF NOT EXISTS `verifier_known_tbl` (id INT PRIMARY KEY)', 'TestPhase');
    tracker.recordExecutedDdl('CREATE VIEW `verifier_known_view` AS SELECT 1', 'TestPhase');
    tracker.recordExecutedDdl('CREATE TRIGGER `verifier_known_trig` BEFORE INSERT ON `verifier_known_tbl` FOR EACH ROW BEGIN END', 'TestPhase');
    tracker.recordExecutedDdl('CREATE PROCEDURE `verifier_known_proc`() BEGIN SELECT 1; END', 'TestPhase');
    tracker.recordExecutedDdl('CREATE FUNCTION `verifier_known_fn`() RETURNS INT RETURN 1', 'TestPhase');
    tracker.recordExecutedDdl('CREATE EVENT `verifier_known_evt` ON SCHEDULE AT CURRENT_TIMESTAMP DO SELECT 1', 'TestPhase');

    state.tables.add('verifier_known_tbl');
    state.views.add('verifier_known_view');
    state.triggers.add('verifier_known_trig');
    state.procedures.add('verifier_known_proc');
    state.functions.add('verifier_known_fn');
    state.events.add('verifier_known_evt');

    // Inject unexpected objects NOT created by the verifier
    state.tables.add('unexpected_external_table');
    state.views.add('unexpected_external_view');
    state.triggers.add('unexpected_external_trigger');
    state.procedures.add('unexpected_external_proc');
    state.functions.add('unexpected_external_fn');
    state.events.add('unexpected_external_event');

    const res = await cleanupPreProvisionedDatabaseObjects(conn, dbName, allowedSet, tracker.toInventory());

    // Only known verifier-created objects were removed
    assert.deepEqual(res.droppedTables, ['verifier_known_tbl']);
    assert.deepEqual(res.droppedViews, ['verifier_known_view']);
    assert.deepEqual(res.droppedTriggers, ['verifier_known_trig']);
    assert.deepEqual(res.droppedProcedures, ['verifier_known_proc']);
    assert.deepEqual(res.droppedFunctions, ['verifier_known_fn']);
    assert.deepEqual(res.droppedEvents, ['verifier_known_evt']);
    assert.equal(res.droppedObjectsCount, 6);

    // Every unexpected object remained completely untouched in the database
    assert.deepEqual(state.tables, new Set(['unexpected_external_table']));
    assert.deepEqual(state.views, new Set(['unexpected_external_view']));
    assert.deepEqual(state.triggers, new Set(['unexpected_external_trigger']));
    assert.deepEqual(state.procedures, new Set(['unexpected_external_proc']));
    assert.deepEqual(state.functions, new Set(['unexpected_external_fn']));
    assert.deepEqual(state.events, new Set(['unexpected_external_event']));

    assert.deepEqual(res.unexpectedObjectsRemaining.tables, ['unexpected_external_table']);
    assert.deepEqual(res.unexpectedObjectsRemaining.views, ['unexpected_external_view']);
    assert.deepEqual(res.unexpectedObjectsRemaining.triggers, ['unexpected_external_trigger']);
    assert.deepEqual(res.unexpectedObjectsRemaining.procedures, ['unexpected_external_proc']);
    assert.deepEqual(res.unexpectedObjectsRemaining.functions, ['unexpected_external_fn']);
    assert.deepEqual(res.unexpectedObjectsRemaining.events, ['unexpected_external_event']);
    assert.equal(res.unexpectedObjectsRemoved.totalObjects, 0);
    assert.equal(res.remainingOwnedObjects.totalObjects, 0);

    // Cleanup MUST report failure because unexpected objects remain
    assert.equal(res.cleanupPassed, false);
    assert.equal(res.remainingObjectsCount, 6);
    assert.equal(res.databaseStillExists, true);
    assert.equal(res.sessionStateRestored, true);
    assert.equal(state.fkChecks, 1);
    assert.ok(!executedSql.some((s) => /DROP\s+(?:DATABASE|SCHEMA)/i.test(s)));
  }

  // Missing, mismatched-database, or incomplete ownership metadata preserves all objects and fails cleanup
  {
    const { conn, state, executedSql } = createStatefulDbConn();
    state.tables.add('verifier_known_tbl');

    const missingMetaRes = await cleanupPreProvisionedDatabaseObjects(
      conn,
      dbName,
      allowedSet,
      undefined as unknown as ModeBObjectOwnershipInventory
    );
    assert.equal(missingMetaRes.cleanupPassed, false);
    assert.equal(missingMetaRes.ownershipVerified, false);
    assert.equal(missingMetaRes.droppedObjectsCount, 0);
    assert.deepEqual(state.tables, new Set(['verifier_known_tbl']));
    assert.ok(!executedSql.some((s) => /^DROP\s+/i.test(s)));

    const wrongDbTracker = createModeBOwnershipTracker('newsycpt_test_upgrade', emptyInv);
    wrongDbTracker.recordExecutedDdl('CREATE TABLE verifier_known_tbl (id INT)', 'TestA');
    const wrongDbRes = await cleanupPreProvisionedDatabaseObjects(
      conn,
      dbName,
      allowedSet,
      wrongDbTracker.toInventory()
    );
    assert.equal(wrongDbRes.cleanupPassed, false);
    assert.equal(wrongDbRes.droppedObjectsCount, 0);

    const trackerIncomplete = createModeBOwnershipTracker(dbName, emptyInv);
    trackerIncomplete.recordExecutedDdl('CREATE TABLE verifier_known_tbl (id INT)', 'TestA');
    trackerIncomplete.recordExecutedDdl('CREATE SEQUENCE mysterious_untracked_seq START WITH 1', 'TestA');
    const incompleteRes = await cleanupPreProvisionedDatabaseObjects(
      conn,
      dbName,
      allowedSet,
      trackerIncomplete.toInventory()
    );
    assert.equal(incompleteRes.cleanupPassed, false);
    assert.equal(incompleteRes.ownershipComplete, false);
    assert.equal(incompleteRes.droppedObjectsCount, 0);
    assert.deepEqual(state.tables, new Set(['verifier_known_tbl']));
  }

  // Cleanup exceptions restore FOREIGN_KEY_CHECKS; failed session-state restoration causes cleanup failure
  {
    const { conn, state } = createStatefulDbConn({ dropThrowsOnTable: 'failing_tbl' });
    const tracker = createModeBOwnershipTracker(dbName, emptyInv);
    tracker.recordExecutedDdl('CREATE TABLE failing_tbl (id INT)', 'TestA');
    tracker.recordExecutedDdl('CREATE TABLE succeeding_tbl (id INT)', 'TestA');
    state.tables.add('failing_tbl');
    state.tables.add('succeeding_tbl');

    const errRes = await cleanupPreProvisionedDatabaseObjects(conn, dbName, allowedSet, tracker.toInventory());
    assert.equal(errRes.cleanupPassed, false);
    assert.equal(errRes.sessionStateRestored, true);
    assert.equal(state.fkChecks, 1, 'FOREIGN_KEY_CHECKS must be restored to 1 even when DROP fails');
    assert.equal(state.tables.has('failing_tbl'), true);
    assert.equal(state.tables.has('succeeding_tbl'), false);
  }

  {
    const { conn: failRestoreConn, state: failRestoreState } = createStatefulDbConn({ failFkRestore: true });
    const tracker1 = createModeBOwnershipTracker(dbName, emptyInv);
    tracker1.recordExecutedDdl('CREATE TABLE temp_tbl (id INT)', 'TestA');
    failRestoreState.tables.add('temp_tbl');
    const failRestoreRes = await cleanupPreProvisionedDatabaseObjects(failRestoreConn, dbName, allowedSet, tracker1.toInventory());
    assert.equal(failRestoreRes.sessionStateRestored, false);
    assert.equal(failRestoreRes.cleanupPassed, false);

    const { conn: mismatchRestoreConn, state: mismatchRestoreState } = createStatefulDbConn({ ignoreFkRestoreValue: true });
    const tracker2 = createModeBOwnershipTracker(dbName, emptyInv);
    tracker2.recordExecutedDdl('CREATE TABLE temp_tbl2 (id INT)', 'TestA');
    mismatchRestoreState.tables.add('temp_tbl2');
    const mismatchRestoreRes = await cleanupPreProvisionedDatabaseObjects(
      mismatchRestoreConn,
      dbName,
      allowedSet,
      tracker2.toInventory()
    );
    assert.equal(mismatchRestoreRes.sessionStateRestored, false);
    assert.equal(mismatchRestoreRes.cleanupPassed, false);
  }

  {
    const tracker = createModeBOwnershipTracker(dbName, emptyInv);
    tracker.recordExecutedDdl('CREATE TABLE temp_tbl (id INT)', 'TestA');
    const { conn: vanishedConn, state } = createStatefulDbConn({ hideDbAfterCleanup: true });
    state.tables.add('temp_tbl');
    const vanishedRes = await cleanupPreProvisionedDatabaseObjects(vanishedConn, dbName, allowedSet, tracker.toInventory());
    assert.equal(vanishedRes.databaseStillExists, false);
    assert.equal(vanishedRes.cleanupPassed, false);
  }
});

test('RELGATE-15: Release gate blocks failed isolation, failed cleanup, missing/incomplete ownershipTracking, unexpected objects, synthetic, and NOT_EXECUTED reports', () => {
  const modeBCombined = makePassingCombinedReport();
  modeBCombined.results[0].details =
    'Executed V1–V25 cleanly on live MariaDB 11.4.13-MariaDB [verificationMode=PREPROVISIONED_CPANEL]; cleanupVerified=true.';

  // 1. Failed isolation blocks release
  const failedIsolation = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  failedIsolation.isolationVerified = false;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, failedIsolation),
    /isolation was not proven/i
  );

  // 2. Failed cleanup blocks release
  const failedCleanup = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  failedCleanup.cleanupVerified = false;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, failedCleanup),
    /cleanup verification failed/i
  );

  // 3. Missing ownershipTracking map (even with ownershipTrackingComplete=true) blocks release
  for (const badMap of [undefined, null, [], 'invalid']) {
    const missingMapReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
    missingMapReport.ownershipTrackingComplete = true;
    (missingMapReport as any).ownershipTracking = badMap;
    assert.throws(
      () => evaluateReleaseGate(modeBCombined, missingMapReport),
      /requires a valid ownershipTracking object/i
    );
  }

  // 4. Missing database entry, extra 4th key, or wrong DB count blocks release
  const missingEntryReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  delete (missingEntryReport.ownershipTracking as any).newsycpt_test_interrupt;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, missingEntryReport),
    /exact entries for the 3 target databases/i
  );

  const extraEntryReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  (extraEntryReport.ownershipTracking as any).newsycpt_extra = { ...extraEntryReport.ownershipTracking!.newsycpt_test_fresh };
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, extraEntryReport),
    /exact entries for the 3 target databases/i
  );

  // 5. Incorrect initial inventory count / captured flag blocks release
  for (const badInit of [
    { initialInventoryCaptured: false },
    { initialObjectCount: 1 },
    { initialObjectCount: -1 },
    { initialObjectCount: '0' },
  ]) {
    const badInitReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
    Object.assign((badInitReport.ownershipTracking as any).newsycpt_test_fresh, badInit);
    assert.throws(
      () => evaluateReleaseGate(modeBCombined, badInitReport),
      /incomplete or invalid Mode B ownership metadata/i
    );
  }

  // 6. Incomplete ownership metadata blocks release (including ownershipComplete=false, incompleteReasons non-empty, or db mismatch)
  const incompleteOwnership = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  incompleteOwnership.ownershipTrackingComplete = false;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, incompleteOwnership),
    /ownership tracking is missing or incomplete/i
  );
  for (const badMeta of [
    { ownershipComplete: false },
    { incompleteReasons: ['Unrecognized CREATE DDL statement'] },
    { database: 'newsycpt_test_fresh' },
    { views: 'not-an-array' },
  ]) {
    const badMetaReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
    Object.assign((badMetaReport.ownershipTracking as any).newsycpt_test_upgrade, badMeta);
    assert.throws(
      () => evaluateReleaseGate(modeBCombined, badMetaReport),
      /incomplete or invalid Mode B ownership metadata/i
    );
  }

  // 7. Unexpected remaining objects block release
  const unexpectedFlag = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  unexpectedFlag.unexpectedObjectsDetected = true;
  assert.throws(
    () => evaluateReleaseGate(modeBCombined, unexpectedFlag),
    /unexpected non-verifier-owned database objects/i
  );

  // 8. Synthetic reports cannot pass
  const synth = { ...makePassingMariadb025Report('PREPROVISIONED_CPANEL'), synthetic: true };
  assert.equal(assessReleaseGateStatus(modeBCombined, synth).gateStatus, 'FAILED');

  // 9. NOT_EXECUTED live MariaDB verification cannot pass
  const notExec = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  notExec.overallStatus = 'NOT_EXECUTED';
  notExec.status = 'NOT_EXECUTED';
  assert.equal(assessReleaseGateStatus(modeBCombined, notExec).gateStatus, 'NOT_EXECUTED');
  assert.throws(() => evaluateReleaseGate(modeBCombined, notExec), /not executed/i);
});

test('RELGATE-16: MysqlDatabase.runSchemaMigration tracks bootstrap tables and all V1-V25 CREATE statements across fresh, upgrade, and interrupted recovery paths', async () => {
  const emptyInv: DatabaseObjectInventory = {
    tables: [],
    views: [],
    triggers: [],
    procedures: [],
    functions: [],
    routines: [],
    events: [],
    totalObjects: 0,
  };

  function createStatefulMigrationPool(opts?: { interruptOnOrder25Alter?: boolean }) {
    const appliedVersions = new Map<string, string>();
    const migrationRuns = new Map<string, { status: string; lastIdx: number; total: number; err: string | null }>();
    let hasMigrationsTbl = false;
    let hasRunsTbl = false;
    let hasCampTbl = false;
    let hasRefTbl = false;
    let hasArchiveTbl = false;
    let archiveCurrencyLen = 32;
    const campCols = new Set<string>();
    const refCols = new Set<string>();
    const campRows: any[] = [];
    const refRows: any[] = [];
    const archiveRows: any[] = [];
    let interruptedOnce = false;

    const handleSql = async (sql: string, params: any[] = []): Promise<[any, any]> => {
      const trimmed = sql.trim();
      if (/^SHOW TABLES LIKE 'schema_migrations'/i.test(trimmed)) {
        return [hasMigrationsTbl ? [{ Table: 'schema_migrations' }] : [], []];
      }
      if (/^SHOW TABLES LIKE 'schema_migration_runs'/i.test(trimmed)) {
        return [hasRunsTbl ? [{ Table: 'schema_migration_runs' }] : [], []];
      }
      if (/^SHOW TABLES LIKE 'referral_campaigns'/i.test(trimmed)) {
        return [hasCampTbl ? [{ Table: 'referral_campaigns' }] : [], []];
      }
      if (/^SHOW TABLES LIKE 'referrals'/i.test(trimmed)) {
        return [hasRefTbl ? [{ Table: 'referrals' }] : [], []];
      }
      if (/^SHOW TABLES LIKE 'referral_legacy_history_archive'/i.test(trimmed)) {
        return [hasArchiveTbl ? [{ Table: 'referral_legacy_history_archive' }] : [], []];
      }
      if (/INFORMATION_SCHEMA\.COLUMNS/i.test(trimmed)) {
        const table = String(params[0] || '').toLowerCase();
        if (table === 'referral_campaigns' && hasCampTbl) {
          return [[...campCols].map((col) => ({ column_name: col, char_max_len: col === 'currency' ? 32 : null })), []];
        }
        if (table === 'referrals' && hasRefTbl) {
          return [[...refCols].map((col) => ({ column_name: col, char_max_len: col === 'currency' ? 32 : null })), []];
        }
        if (table === 'referral_legacy_history_archive' && hasArchiveTbl) {
          return [
            ['source_table', 'source_id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'archived_at'].map((col) => ({
              column_name: col,
              char_max_len: col === 'currency' ? archiveCurrencyLen : null,
            })),
            [],
          ];
        }
        return [[], []];
      }
      if (/^CREATE TABLE IF NOT EXISTS schema_migrations\b/i.test(trimmed)) {
        hasMigrationsTbl = true;
        return [[], []];
      }
      if (/^CREATE TABLE IF NOT EXISTS schema_migration_runs\b/i.test(trimmed)) {
        hasRunsTbl = true;
        return [[], []];
      }
      if (/^CREATE TABLE IF NOT EXISTS referral_campaigns\b/i.test(trimmed)) {
        hasCampTbl = true;
        for (const c of ['id', 'code', 'name', 'is_active', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'created_at']) {
          campCols.add(c);
        }
        return [[], []];
      }
      if (/^CREATE TABLE IF NOT EXISTS referrals\b/i.test(trimmed)) {
        hasRefTbl = true;
        for (const c of ['id', 'campaign_id', 'referrer_user_id', 'referred_user_id', 'status', 'bonus_amount_rwf', 'created_at']) {
          refCols.add(c);
        }
        return [[], []];
      }
      if (/^CREATE TABLE IF NOT EXISTS referral_legacy_history_archive\b/i.test(trimmed)) {
        hasArchiveTbl = true;
        archiveCurrencyLen = /currency VARCHAR\(16\)/i.test(trimmed) ? 16 : 32;
        return [[], []];
      }
      if (/^ALTER TABLE referral_legacy_history_archive MODIFY COLUMN currency VARCHAR\(32\)/i.test(trimmed)) {
        archiveCurrencyLen = 32;
        return [[], []];
      }
      if (/^ALTER TABLE referral_campaigns\b/i.test(trimmed)) {
        if (/ADD COLUMN IF NOT EXISTS currency\b/i.test(trimmed)) {
          for (const c of ['currency', 'bonus_amount_usd_cents', 'min_qualifying_task_reward_usd_cents', 'currency_review_status', 'currency_review_notes']) {
            campCols.add(c);
          }
        }
        for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
          campCols.delete(m[1].toLowerCase());
        }
        return [[], []];
      }
      if (/^ALTER TABLE referrals\b/i.test(trimmed)) {
        if (/ADD COLUMN IF NOT EXISTS currency\b/i.test(trimmed)) {
          for (const c of ['currency', 'bonus_amount_usd_cents', 'currency_review_status', 'currency_review_notes']) {
            refCols.add(c);
          }
        }
        for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
          refCols.delete(m[1].toLowerCase());
        }
        return [[], []];
      }
      if (/v24_archive_preflight_guard/i.test(trimmed)) {
        if (!hasArchiveTbl) {
          const err: any = new Error("Table 'referral_legacy_history_archive' doesn't exist");
          err.code = 'ER_NO_SUCH_TABLE';
          err.errno = 1146;
          throw err;
        }
        const hasComplete = archiveRows.some((r) => r.source_table === '__ARCHIVE_STATE__' && r.source_id === 'V24_ARCHIVE_COMPLETE');
        const hasIncomplete = archiveRows.some((r) => r.source_table === '__ARCHIVE_STATE__' && r.source_id === 'V24_ARCHIVE_INCOMPLETE');
        const campOk = campRows.every((c) => archiveRows.some((a) => a.source_table === 'referral_campaigns' && a.source_id === String(c.id)));
        const refOk = refRows.every((r) => archiveRows.some((a) => a.source_table === 'referrals' && a.source_id === String(r.id)));
        if (!hasComplete || hasIncomplete || !campOk || !refOk) {
          const err: any = new Error('Subquery returns more than 1 row');
          err.code = 'ER_SUBQUERY_NO_1_ROW';
          err.errno = 1242;
          throw err;
        }
        return [[{ v24_archive_preflight_guard: 'AURUM_V24_PREFLIGHT_OK' }], []];
      }
      if (/FROM referral_legacy_history_archive/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
        const filtered = /WHERE source_table IN/i.test(trimmed)
          ? archiveRows.filter((r) => r.source_table === 'referral_campaigns' || r.source_table === 'referrals')
          : archiveRows;
        return [filtered.map((r) => ({ ...r })), []];
      }
      if (/FROM\s+`?referral_campaigns`?\s+ORDER BY/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
        return [campRows.map((r) => ({ ...r })), []];
      }
      if (/FROM\s+`?referrals`?\s+ORDER BY/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
        return [refRows.map((r) => ({ ...r })), []];
      }
      if (/^INSERT INTO referral_legacy_history_archive\b/i.test(trimmed)) {
        if (/ON DUPLICATE KEY UPDATE/i.test(trimmed)) {
          const [source_table, source_id, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf] = params;
          const idx = archiveRows.findIndex((r) => r.source_table === source_table && r.source_id === source_id);
          const next = {
            source_table,
            source_id,
            currency: 'CERTIFIED',
            currency_review_status: 'VERIFIED',
            currency_review_notes,
            bonus_amount_rwf,
            min_qualifying_task_reward_rwf,
            archived_at: '2026-11-25 00:00:00',
          };
          if (idx >= 0) archiveRows[idx] = next;
          else archiveRows.push(next);
          return [[], []];
        }
        const [source_table, source_id, currency, currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf] = params;
        archiveRows.push({
          source_table,
          source_id,
          currency,
          currency_review_status,
          currency_review_notes,
          bonus_amount_rwf,
          min_qualifying_task_reward_rwf,
          archived_at: '2026-11-25 00:00:00',
        });
        return [[], []];
      }
      if (/^DELETE FROM referral_legacy_history_archive WHERE source_table = \? AND source_id = \?/i.test(trimmed)) {
        const [tbl, sid] = params;
        for (let idx = archiveRows.length - 1; idx >= 0; idx--) {
          if (archiveRows[idx].source_table === tbl && archiveRows[idx].source_id === sid) {
            archiveRows.splice(idx, 1);
          }
        }
        return [[], []];
      }
      if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
        return [
          [...appliedVersions.entries()].map(([version, checksum]) => ({
            version,
            name: version,
            applied_at: '2026-11-25 00:00:00',
            checksum,
          })),
          [],
        ];
      }
      if (/^SELECT version FROM schema_migrations WHERE version = \? LIMIT 1/i.test(trimmed)) {
        const ver = String(params[0] || '');
        return [appliedVersions.has(ver) ? [{ version: ver }] : [], []];
      }
      if (/^SELECT version, checksum FROM schema_migrations WHERE version = \?/i.test(trimmed)) {
        const ver = String(params[0] || '');
        const cs = appliedVersions.get(ver);
        return [cs !== undefined ? [{ version: ver, checksum: cs }] : [], []];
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
      if (
        opts?.interruptOnOrder25Alter &&
        !interruptedOnce &&
        trimmed.includes('ALTER TABLE wallet_adjustment_requests') &&
        trimmed.includes('idempotency_payload_hash')
      ) {
        interruptedOnce = true;
        const err: any = new Error('Simulated mid-025 interruption');
        err.code = 'PROTOCOL_CONNECTION_LOST';
        throw err;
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
    return { pool, appliedVersions, campCols, refCols, campRows, refRows, archiveRows };
  }

  // 1. Fresh install V1-V25 tracks schema_migrations, schema_migration_runs, and V1-V25 CREATE tables
  {
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    const { pool, campCols, refCols } = createStatefulMigrationPool();
    runner.attachPoolForTesting(pool);
    const tracker = createModeBOwnershipTracker('newsycpt_test_fresh', emptyInv);

    const res = await runner.runSchemaMigration({
      dryRun: false,
      onDdlExecuted: (sql, ctx) => tracker.recordExecutedDdl(sql, `Fresh_${ctx.phase}`),
    });
    assert.equal(res.success, true);
    assert.equal(res.appliedVersions.length, 27);
    assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
    assert.equal(campCols.has('bonus_amount_rwf'), false);
    assert.equal(refCols.has('currency_review_status'), false);

    const inv = tracker.toInventory();
    assert.equal(inv.ownershipComplete, true);
    assert.ok(inv.tables.includes('schema_migrations'));
    assert.ok(inv.tables.includes('schema_migration_runs'));
    assert.ok(inv.tables.includes('users'));
    assert.ok(inv.tables.includes('referral_legacy_history_archive'));
    assert.ok(inv.tables.includes('financial_idempotency_keys'));
  }

  // 2. Upgrade V1-V24 -> V25 + Interrupted Recovery track all bootstrap and migration CREATE tables
  {
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    const { pool } = createStatefulMigrationPool({ interruptOnOrder25Alter: true });
    runner.attachPoolForTesting(pool);
    const tracker = createModeBOwnershipTracker('newsycpt_test_interrupt', emptyInv);

    // Pre-apply V1-V24 via a helper runner sharing the same mock state
    const plan = runner.getMigrationPlan().filter((s) => s.order <= 24);
    const conn = await pool.getConnection();
    await conn.query('CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(100) PRIMARY KEY, name VARCHAR(150) NOT NULL, checksum VARCHAR(64))');
    tracker.recordExecutedDdl('CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(100) PRIMARY KEY)', 'pre25_bootstrap');
    for (const step of plan) {
      if (step.order === 24) {
        await runner.prepareV24ReferralArchive(conn as any, (sql, ctx) =>
          tracker.recordExecutedDdl(sql, `pre25_${ctx.phase}`)
        );
      }
      const fullPath = path.resolve(process.cwd(), ...step.relativeParts);
      const rawSql = fs.readFileSync(fullPath, 'utf8');
      const cleaned = rawSql.split(/\r?\n/).filter((l) => !l.trimStart().startsWith('--')).join('\n');
      for (const stmt of cleaned.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s.length > 5)) {
        await conn.query(stmt);
        tracker.recordExecutedDdl(stmt, `pre25_v${step.order}`);
      }
      const { createHash } = await import('node:crypto');
      const sha = createHash('sha256').update(rawSql, 'utf8').digest('hex');
      await conn.query('INSERT IGNORE INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)', [step.version, step.name, sha]);
    }
    conn.release();

    // First attempt of 025 interrupts mid-way after creating financial_idempotency_keys
    await assert.rejects(
      () =>
        runner.runSchemaMigration({
          dryRun: false,
          onDdlExecuted: (sql, ctx) => tracker.recordExecutedDdl(sql, `InterruptFail_${ctx.phase}`),
        }),
      (err: any) => err?.name === 'MigrationExecutionError'
    );

    // Recovery attempt resumes and completes cleanly
    const resumed = await runner.runSchemaMigration({
      dryRun: false,
      allowPartialResume: true,
      onDdlExecuted: (sql, ctx) => tracker.recordExecutedDdl(sql, `InterruptResume_${ctx.phase}`),
    });
    assert.equal(resumed.success, true);
    assert.deepEqual(resumed.appliedVersions, [
      '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
      '2026.11.29_v26_wallet_credit_approval_mode',
      '2026.12.08_v27_remove_wallet_credit_approval_mode',
    ]);

    const inv = tracker.toInventory();
    assert.equal(inv.ownershipComplete, true);
    assert.ok(inv.tables.includes('schema_migrations'));
    assert.ok(inv.tables.includes('schema_migration_runs'));
    assert.ok(inv.tables.includes('referral_legacy_history_archive'));
    assert.ok(inv.tables.includes('financial_idempotency_keys'));
  }
});

test('RELGATE-17: V24 archival conflicts and unrecoverable partial-DDL states halt migration runner before any destructive DDL', async () => {
  const plan = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } }).getMigrationPlan();
  const sha = (relParts: string[]) =>
    crypto.createHash('sha256').update(fs.readFileSync(path.resolve(process.cwd(), ...relParts), 'utf8')).digest('hex');

  function makeBlockingV24Pool(mode: 'conflict' | 'dropped_without_archive') {
    const appliedVersions = new Map<string, string>(
      plan.filter((s) => s.order <= 23).map((s) => [s.version, sha(s.relativeParts)])
    );
    const executedDropStatements: string[] = [];
    const campCols =
      mode === 'dropped_without_archive'
        ? ['id', 'currency', 'bonus_amount_usd_cents', 'created_at']
        : ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'bonus_amount_usd_cents', 'created_at'];
    const refCols = ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'bonus_amount_usd_cents', 'created_at'];
    const campRows = [
      {
        id: 'ref_camp_default',
        currency: 'RWF',
        currency_review_status: 'VERIFIED',
        currency_review_notes: 'Legacy baseline',
        bonus_amount_rwf: 2000,
        min_qualifying_task_reward_rwf: 1000,
        bonus_amount_usd_cents: null,
        created_at: '2026-04-01 00:00:00',
      },
    ];
    const archiveRows =
      mode === 'conflict'
        ? [
            {
              source_table: 'referral_campaigns',
              source_id: 'ref_camp_default',
              currency: 'CDF',
              currency_review_status: 'VERIFIED',
              currency_review_notes: 'Legacy baseline',
              bonus_amount_rwf: 2000,
              min_qualifying_task_reward_rwf: 1000,
              archived_at: '2026-11-24 00:00:00',
            },
          ]
        : [];

    const handleSql = async (sql: string, params: any[] = []): Promise<[any, any]> => {
      const trimmed = sql.trim();
      if (/DROP COLUMN/i.test(trimmed)) {
        executedDropStatements.push(trimmed);
      }
      if (/^SHOW TABLES LIKE 'schema_migrations'/i.test(trimmed)) return [[{ Table: 'schema_migrations' }], []];
      if (/^SHOW TABLES LIKE 'schema_migration_runs'/i.test(trimmed)) return [[], []];
      if (/^SHOW TABLES LIKE 'referral_campaigns'/i.test(trimmed)) return [[{ Table: 'referral_campaigns' }], []];
      if (/^SHOW TABLES LIKE 'referrals'/i.test(trimmed)) return [[{ Table: 'referrals' }], []];
      if (/^SHOW TABLES LIKE 'referral_legacy_history_archive'/i.test(trimmed)) {
        return [mode === 'conflict' ? [{ Table: 'referral_legacy_history_archive' }] : [], []];
      }
      if (/INFORMATION_SCHEMA\.COLUMNS/i.test(trimmed)) {
        const t = String(params[0] || '').toLowerCase();
        if (t === 'referral_campaigns') return [campCols.map((c) => ({ column_name: c, char_max_len: c === 'currency' ? 32 : null })), []];
        if (t === 'referrals') return [refCols.map((c) => ({ column_name: c, char_max_len: c === 'currency' ? 32 : null })), []];
        if (t === 'referral_legacy_history_archive' && mode === 'conflict') {
          return [['source_table', 'source_id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'archived_at'].map((c) => ({ column_name: c, char_max_len: c === 'currency' ? 32 : null })), []];
        }
        return [[], []];
      }
      if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
        return [[...appliedVersions.entries()].map(([version, checksum]) => ({ version, name: version, applied_at: '2026-11-24 00:00:00', checksum })), []];
      }
      if (/^SELECT version FROM schema_migrations WHERE version = \? LIMIT 1/i.test(trimmed)) {
        const ver = String(params[0] || '');
        return [appliedVersions.has(ver) ? [{ version: ver }] : [], []];
      }
      if (/FROM referral_legacy_history_archive/i.test(trimmed)) {
        return [archiveRows.map((r) => ({ ...r })), []];
      }
      if (/FROM\s+`?referral_campaigns`?\s+ORDER BY/i.test(trimmed)) {
        return [campRows.map((r) => ({ ...r })), []];
      }
      if (/FROM\s+`?referrals`?\s+ORDER BY/i.test(trimmed)) {
        return [[], []];
      }
      return [[], []];
    };
    const pool: any = {
      query: handleSql,
      execute: handleSql,
      end: async () => {},
      getConnection: async () => ({ query: handleSql, execute: handleSql, release: () => {} }),
    };
    return { pool, executedDropStatements };
  }

  for (const mode of ['conflict', 'dropped_without_archive'] as const) {
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    const { pool, executedDropStatements } = makeBlockingV24Pool(mode);
    runner.attachPoolForTesting(pool);

    const status = await runner.verifyMigrationState();
    assert.equal(status.canSafelyMigrate, false);
    assert.equal(status.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
      (err: unknown) =>
        err instanceof V24ArchiveError &&
        err.code === (mode === 'conflict' ? 'V24_ARCHIVE_CONFLICT' : 'V24_ARCHIVE_BACKUP_REQUIRED')
    );
    assert.equal(executedDropStatements.length, 0, 'V24 destructive DROP COLUMN must NEVER execute when archive certification fails');
  }
});

test('RELGATE-18: parseMariadb025Report and parseTestRunnerJsonSummary ignore trailing stderr after JSON report', () => {
  const sampleReport = makePassingMariadb025Report('PREPROVISIONED_CPANEL');
  const combinedWithTrailingStderr = `${JSON.stringify(sampleReport, null, 2)}\n\n[AURUM-MIGRATION-FAILED] {"failedVersion":"2026.11.25_v25","sqlCode":"PROTOCOL_CONNECTION_LOST"}\n`;
  const parsedM25 = parseMariadb025Report(combinedWithTrailingStderr, 0);
  assert.equal(parsedM25.overallStatus, 'PASSED');
  assert.equal(parsedM25.verificationMode, 'PREPROVISIONED_CPANEL');
  assert.equal(parsedM25.cleanupVerified, true);

  const combinedTest = makePassingCombinedReport();
  const testOutputWithTrailing = `[AURUM-BOOT] test banner\n${JSON.stringify(combinedTest, null, 2)}\n[AURUM-STDERR] trailing log {"noise":true}\n`;
  const parsedTest = parseTestRunnerJsonSummary(testOutputWithTrailing);
  assert.equal(parsedTest.total, combinedTest.total);
  assert.equal(parsedTest.passed, combinedTest.passed);
});

