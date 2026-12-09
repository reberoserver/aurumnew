import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import esbuild from 'esbuild';
import {
  db,
  getDatabaseClient,
  initSqliteDevDatabase,
  setDatabaseClient,
} from './db.ts';
import { initializeRuntimeConfig } from './runtimeConfig.ts';
import {
  cleanupDisposableTestDbFiles,
  createIsolatedTestExpressApp,
  executeIsolatedTestCase,
  resolveDisposableTestDbDir,
  resolveExpressFactory,
  runAutomatedTestSuite,
  TestNotExecutedError,
} from './tests.ts';
import { apiRouter, isValidTestOperatorSecret } from './routes.ts';

test('AURUM Automated Test Runner — Express Module Interop & Reporting Regression Suite', async (t) => {
  const prevAurumEnv = process.env.AURUM_ENV;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDriver = process.env.DATABASE_DRIVER;

  process.env.AURUM_ENV = 'test';
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_DRIVER = 'sqlite';
  initializeRuntimeConfig(process.env);

  const prevDb = getDatabaseClient();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurum-interop-test-'));
  const tempDbPath = path.join(tempDir, 'isolated_runner.db');
  await initSqliteDevDatabase(tempDbPath);

  t.after(async () => {
    try {
      await db.close();
    } catch {
      // ignore
    }
    setDatabaseClient(prevDb);
    fs.rmSync(tempDir, { recursive: true, force: true });

    if (prevAurumEnv === undefined) delete process.env.AURUM_ENV;
    else process.env.AURUM_ENV = prevAurumEnv;

    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;

    if (prevDriver === undefined) delete process.env.DATABASE_DRIVER;
    else process.env.DATABASE_DRIVER = prevDriver;
  });

  await t.test('1. Express resolves to a callable application factory across direct, default, and CJS-wrapped shapes', () => {
    const factory = resolveExpressFactory(express);
    assert.equal(typeof factory, 'function', 'Static import express must resolve to a callable function');
    const app = factory();
    assert.equal(typeof app, 'function', 'Express factory must return a callable app instance');
    assert.equal(typeof app.use, 'function', 'Express app instance must expose .use()');

    // Verify interop resolution for ESM/CJS wrapper shapes
    const fromSingleDefault = resolveExpressFactory({ default: express });
    assert.equal(fromSingleDefault, factory);

    const fromDoubleDefault = resolveExpressFactory({ default: { default: express } });
    assert.equal(fromDoubleDefault, factory);

    assert.throws(
      () => resolveExpressFactory({}),
      /Express module did not resolve to a callable application factory/
    );
    assert.throws(
      () => resolveExpressFactory({ default: { notAFunction: true } }),
      /Express module did not resolve to a callable application factory/
    );
  });

  await t.test('2. Source and compiled CommonJS server bundle eliminate dynamic import("express") / expressMod.default()', () => {
    const testsSource = fs.readFileSync(path.resolve(process.cwd(), 'src', 'server', 'tests.ts'), 'utf8');
    assert.match(testsSource, /^import express from 'express';/m);
    assert.ok(!testsSource.includes("import('express')"), 'tests.ts must not use dynamic import("express")');
    assert.ok(!testsSource.includes('expressMod.default'), 'tests.ts must not call expressMod.default()');

    // Compile server.ts with the exact production esbuild CJS settings used by build:server
    const built = esbuild.buildSync({
      entryPoints: [path.resolve(process.cwd(), 'server.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      packages: 'external',
      write: false,
    });
    const compiledCjs = built.outputFiles[0].text;
    assert.ok(!compiledCjs.includes('await import("express")'), 'CJS bundle must not emit dynamic import("express")');
    assert.ok(!compiledCjs.includes('expressMod.default'), 'CJS bundle must not emit expressMod.default()');
    assert.ok(compiledCjs.includes('require("express")'), 'CJS bundle must load express via CommonJS require');
  });

  await t.test('3. Automated Test Runner initializes its Express test app and mounts /api routes cleanly', async () => {
    const testApp = createIsolatedTestExpressApp(apiRouter, express);
    const server = http.createServer(testApp);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { port: number };
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/system/features`);
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.currency, 'USD');
      assert.equal(body.database.engine, 'sqlite');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test('4. Failure reporting accurately captures thrown errors and NOT_EXECUTED markers rather than hiding them', async () => {
    const failedResult = await executeIsolatedTestCase(
      'REG-FAIL-01',
      'REGRESSION',
      'Simulated Express Resolution Failure',
      async () => {
        throw new TypeError('expressMod.default is not a function');
      }
    );
    assert.equal(failedResult.passed, false);
    assert.equal(failedResult.status, 'FAILED');
    assert.match(failedResult.details, /expressMod\.default is not a function/);
    assert.ok(failedResult.error && failedResult.error.includes('TypeError'), 'Failure stack must be preserved');

    const notExecutedResult = await executeIsolatedTestCase(
      'REG-SKIP-01',
      'REGRESSION',
      'Simulated Unconfigured External Dependency',
      async () => {
        throw new TestNotExecutedError('Live MariaDB host not configured');
      }
    );
    assert.equal(notExecutedResult.passed, false);
    assert.equal(notExecutedResult.status, 'NOT_EXECUTED');
    assert.match(notExecutedResult.details, /Live MariaDB host not configured/);
  });

  await t.test('5. Complete Automated Test Suite executes via /api/tests/run and reports individual results accurately', async () => {
    const testApp = createIsolatedTestExpressApp(apiRouter, express);
    const server = http.createServer(testApp);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { port: number };
      const resp = await fetch(`http://127.0.0.1:${addr.port}/api/tests/run`);
      assert.equal(resp.status, 200, 'Automated Test Runner HTTP endpoint must succeed without 500 interop error');
      const report = await resp.json();

      assert.equal(report.isolationVerified, true);
      assert.ok(report.total > 250, `Expected full suite (>250 tests), got ${report.total}`);
      assert.equal(report.failed, 0, `Expected 0 failed tests, got ${report.failed}`);
      assert.equal(report.total, report.passed + report.failed + report.notExecuted);
      assert.equal(report.results.length, report.total);

      // Confirm core covered workflows are present and individually reported
      const byId = new Map<string, any>(report.results.map((r: any) => [r.id, r]));
      for (const expectedId of ['TEST-01', 'TEST-04', 'TEST-07', 'TEST-12', 'TEST-13', 'TEST-16', 'TD-05']) {
        const entry = byId.get(expectedId);
        assert.ok(entry, `Expected ${expectedId} in individual results`);
        assert.equal(entry.status, 'PASSED', `Expected ${expectedId} to pass`);
        assert.equal(entry.passed, true);
        assert.equal(typeof entry.durationMs, 'number');
        assert.ok(typeof entry.details === 'string' && entry.details.length > 0);
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test('6. /api/tests/run operator-secret comparison validates UTF-8 byte lengths safely without HTTP 500', async () => {
    const validAsciiSecret = 'AurumOperatorSecret_2026_ValidKey!';
    const validUtf8Secret = 'AurumOpérateurSécurisé_2026_Clé!';
    const sixteenByteAscii = 'A'.repeat(16);
    const sixteenCharMultiByte = `${'A'.repeat(15)}é`; // 16 UTF-16 chars, 17 UTF-8 bytes

    assert.equal(isValidTestOperatorSecret(validAsciiSecret, validAsciiSecret), true);
    assert.equal(isValidTestOperatorSecret(validUtf8Secret, validUtf8Secret), true);
    assert.equal(isValidTestOperatorSecret(sixteenCharMultiByte, sixteenByteAscii), false);
    assert.equal(isValidTestOperatorSecret('wrong-length', validAsciiSecret), false);
    assert.equal(isValidTestOperatorSecret(`${validAsciiSecret}-extra`, validAsciiSecret), false);
    assert.equal(isValidTestOperatorSecret('short-secret', 'short-secret'), false);
    assert.equal(isValidTestOperatorSecret(['dup-header'], validAsciiSecret), false);

    const prevOperatorSecret = process.env.TEST_OPERATOR_SECRET;
    process.env.TEST_OPERATOR_SECRET = sixteenByteAscii;
    const testApp = createIsolatedTestExpressApp(apiRouter, express);
    const server = http.createServer(testApp);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}/api/tests/run`;

      // Multi-byte UTF-8 header matching JS char length (16 chars / 17 bytes) in production-like mode -> 403 JSON, never 500
      process.env.NODE_ENV = 'production';
      const multiByteProdRes = await fetch(baseUrl, {
        headers: { 'x-test-authorization': sixteenCharMultiByte },
      });
      assert.equal(multiByteProdRes.status, 403);
      const multiByteProdBody = await multiByteProdRes.json();
      assert.equal(multiByteProdBody.code, 'RBAC_PERMISSION_DENIED');

      // Wrong-length header in test mode -> controlled 401 JSON, never 500
      process.env.NODE_ENV = 'test';
      const wrongLenTestRes = await fetch(baseUrl, {
        headers: { 'x-test-authorization': 'too-short' },
      });
      assert.equal(wrongLenTestRes.status, 401);
      const wrongLenTestBody = await wrongLenTestRes.json();
      assert.equal(wrongLenTestBody.code, 'RBAC_PERMISSION_DENIED');

      // Multi-byte header in test mode -> controlled 401 JSON, never 500
      const multiByteTestRes = await fetch(baseUrl, {
        headers: { 'x-test-authorization': 'multibyte-clé-123' },
      });
      assert.equal(multiByteTestRes.status, 401);

      // Valid secret in test mode -> 200 JSON report
      const validRes = await fetch(baseUrl, {
        headers: { 'x-test-authorization': sixteenByteAscii },
      });
      assert.equal(validRes.status, 200);
      const validBody = await validRes.json();
      assert.equal(validBody.failed, 0);
    } finally {
      process.env.NODE_ENV = 'test';
      if (prevOperatorSecret === undefined) delete process.env.TEST_OPERATOR_SECRET;
      else process.env.TEST_OPERATOR_SECRET = prevOperatorSecret;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  await t.test('7. Disposable test DB directory prefers writable data/ dir, falls back cleanly, and never touches live DB', () => {
    const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aurum-dbdir-test-'));
    try {
      const writablePreferred = path.join(sandboxRoot, 'data');
      const fallbackDir = path.join(sandboxRoot, 'fallback-aurum-data');

      // 1. Writable preferred directory is selected and created when absent
      const chosenWritable = resolveDisposableTestDbDir(writablePreferred, fallbackDir);
      assert.equal(chosenWritable, writablePreferred);
      assert.equal(fs.existsSync(writablePreferred), true);
      assert.equal(fs.existsSync(fallbackDir), false);

      // 2. Unwritable preferred path (regular file blocking directory creation/write) falls back cleanly
      const blockedPreferred = path.join(sandboxRoot, 'blocked-preferred-file');
      fs.writeFileSync(blockedPreferred, 'not-a-directory', 'utf8');
      const chosenFallback = resolveDisposableTestDbDir(blockedPreferred, fallbackDir);
      assert.equal(chosenFallback, fallbackDir);
      assert.equal(fs.existsSync(fallbackDir), true);

      // 3. Cleanup removes only test_disposable_* + -wal/-shm and leaves live aurum.db untouched
      const liveDbFile = path.join(writablePreferred, 'aurum.db');
      const liveDbWal = `${liveDbFile}-wal`;
      fs.writeFileSync(liveDbFile, 'live-db-sentinel', 'utf8');
      fs.writeFileSync(liveDbWal, 'live-wal-sentinel', 'utf8');

      const dispDb = path.join(writablePreferred, 'test_disposable_unit_probe.db');
      fs.writeFileSync(dispDb, 'disp', 'utf8');
      fs.writeFileSync(`${dispDb}-wal`, 'disp-wal', 'utf8');
      fs.writeFileSync(`${dispDb}-shm`, 'disp-shm', 'utf8');

      cleanupDisposableTestDbFiles(dispDb);
      cleanupDisposableTestDbFiles(liveDbFile); // Must be a strict no-op on non-disposable paths

      assert.equal(fs.existsSync(dispDb), false);
      assert.equal(fs.existsSync(`${dispDb}-wal`), false);
      assert.equal(fs.existsSync(`${dispDb}-shm`), false);
      assert.equal(fs.existsSync(liveDbFile), true);
      assert.equal(fs.existsSync(liveDbWal), true);
    } finally {
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
});
