#!/usr/bin/env node
'use strict';

/**
 * AURUM Platform — Automated Versioning & Release Package Synchronization
 *
 * Usage:
 *   node scripts/release.mjs                  (defaults to --bump=patch)
 *   node scripts/release.mjs --bump=minor --summary="..."
 *   node scripts/release.mjs --bump=major
 *   node scripts/release.mjs --version=1.1.0 --summary="..."
 *   node scripts/release.mjs --bump=none --force   (rebuild archives for current version)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { execSync, execFileSync, spawnSync } from 'node:child_process';

const ROOT = process.cwd();

export const REQUIRED_WALLET_AUDIT_IDS = [
  'AUDIT-01',
  'AUDIT-02',
  'AUDIT-03',
  'AUDIT-04',
  'AUDIT-05',
  'AUDIT-06',
  'AUDIT-07',
];

function parseArgs(argv) {
  const opts = {
    bump: 'patch',
    explicitVersion: null,
    summary: '',
    force: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--bump=')) {
      opts.bump = arg.slice('--bump='.length).trim().toLowerCase();
    } else if (arg.startsWith('--version=')) {
      opts.explicitVersion = arg.slice('--version='.length).trim().replace(/^v/, '');
    } else if (arg.startsWith('--summary=')) {
      opts.summary = arg.slice('--summary='.length).trim();
    } else if (arg === '--force') {
      opts.force = true;
    }
  }
  return opts;
}

function parseSemver(ver) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(ver || '').trim());
  if (!m) throw new Error(`Invalid semantic version '${ver}'. Expected MAJOR.MINOR.PATCH.`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function bumpSemver(current, bumpType) {
  const [maj, min, pat] = parseSemver(current);
  if (bumpType === 'major') return `${maj + 1}.0.0`;
  if (bumpType === 'minor') return `${maj}.${min + 1}.0`;
  if (bumpType === 'patch') return `${maj}.${min}.${pat + 1}`;
  if (bumpType === 'none') return current;
  throw new Error(`Unsupported --bump='${bumpType}'. Use patch | minor | major | none.`);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function listSqlMigrationFiles() {
  const migrationsDir = path.join(ROOT, 'db', 'migrations');
  const files = ['db/mysql_migration.sql'];
  if (fs.existsSync(migrationsDir)) {
    const entries = fs
      .readdirSync(migrationsDir)
      .filter((f) => /^\d+.*\.sql$/i.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const f of entries) {
      files.push(`db/migrations/${f}`);
    }
  }
  return files;
}

function extractLatestMigrationVersion() {
  const dbMysqlPath = path.join(ROOT, 'src', 'server', 'dbMysql.ts');
  const src = fs.readFileSync(dbMysqlPath, 'utf8');
  const matches = [...src.matchAll(/version:\s*'(20\d{2}\.\d{2}\.\d{2}_[^']+)'/g)];
  return matches.length > 0 ? matches[matches.length - 1][1] : 'unknown';
}

function writeVersionTs({ version, previousVersion, releaseDate, latestMigration }) {
  const content = `/**
 * Authoritative AURUM Platform Release & Version Metadata
 * Synchronized automatically with package.json and release-metadata.json by scripts/release.mjs.
 */

export const APP_VERSION = '${version}';
export const APP_PREVIOUS_VERSION = '${previousVersion}';
export const APP_RELEASE_DATE = '${releaseDate}';
export const LATEST_MIGRATION_VERSION = '${latestMigration}';

export const RELEASE_PACKAGES = {
  cpanel: \`aurum-cpanel-release-v\${APP_VERSION}.zip\`,
  development: \`aurum-development-complete-v\${APP_VERSION}.zip\`,
  migrations: \`aurum-db-migrations-v\${APP_VERSION}.zip\`,
} as const;
`;
  fs.writeFileSync(path.join(ROOT, 'src', 'version.ts'), content, 'utf8');
}

function updatePackageManifests(nextVersion) {
  const pkgPath = path.join(ROOT, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const previousVersion = pkg.version;
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  const lockPath = path.join(ROOT, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.version = nextVersion;
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = nextVersion;
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  }
  return previousVersion;
}

function updateMigrationChecksums() {
  const sqlFiles = listSqlMigrationFiles();
  const lines = sqlFiles.map((rel) => `${sha256File(path.join(ROOT, rel))}  ${rel}`);
  fs.writeFileSync(path.join(ROOT, 'db', 'MIGRATION_CHECKSUMS.sha256'), lines.join('\n') + '\n', 'utf8');
  return sqlFiles.map((rel) => ({
    file: rel,
    sha256: sha256File(path.join(ROOT, rel)),
  }));
}

function updateChangelog({ version, releaseDate, summary }) {
  const changelogPath = path.join(ROOT, 'CHANGELOG.md');
  const existing = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : '# Changelog\n\n';
  if (existing.includes(`## [${version}]`)) {
    return;
  }
  const note = summary || 'Verified release synchronization, automated build, and package regeneration.';
  const section = `## [${version}] - ${releaseDate}\n### Changed\n- ${note}\n\n`;
  const markerIdx = existing.indexOf('## [');
  const updated =
    markerIdx >= 0
      ? existing.slice(0, markerIdx) + section + existing.slice(markerIdx)
      : existing.trimEnd() + '\n\n' + section;
  fs.writeFileSync(changelogPath, updated, 'utf8');
}

function extractBalancedJsonObject(text, startIdx) {
  if (startIdx < 0 || text[startIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return text.slice(startIdx);
}

export function parseTestRunnerJsonSummary(rawTestOutput) {
  const output = String(rawTestOutput || '');
  const marker = output.lastIndexOf('{\n  "total":');
  const nlBrace = output.lastIndexOf('\n{');
  const jsonStart = marker >= 0 ? marker : nlBrace >= 0 ? nlBrace + 1 : output.indexOf('{');
  if (jsonStart < 0) {
    throw new Error('Test runner did not emit JSON summary.');
  }
  const jsonSlice = extractBalancedJsonObject(output, jsonStart) || output.slice(jsonStart);
  return JSON.parse(jsonSlice);
}

export function isExactMariaDb11413Version(versionString) {
  const s = String(versionString || '').trim();
  return /mariadb/i.test(s) && /(?:^|[^\d])11\.4\.13(?:[^\d]|$)/.test(s);
}

export function parseMariadb025Report(rawOutput, exitStatus = 0) {
  const output = String(rawOutput || '');
  const marker = output.lastIndexOf('{\n  "overallStatus":');
  const nlBrace = output.lastIndexOf('\n{');
  const jsonStart = marker >= 0 ? marker : nlBrace >= 0 ? nlBrace + 1 : output.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const jsonSlice = extractBalancedJsonObject(output, jsonStart) || output.slice(jsonStart);
      const parsed = JSON.parse(jsonSlice);
      if (parsed && typeof parsed === 'object' && typeof parsed.overallStatus === 'string') {
        return {
          ...parsed,
          status: parsed.status || parsed.overallStatus,
          exitStatus,
        };
      }
    } catch {
      // Fall through to blocked/not-executed/failed structured error below
    }
  }
  if (exitStatus === 2) {
    const isNotExecuted = /missing disposable mariadb test credentials|not configured|not executed|unavailable/i.test(output);
    return {
      overallStatus: isNotExecuted ? 'NOT_EXECUTED' : 'BLOCKED',
      status: isNotExecuted ? 'NOT_EXECUTED' : 'BLOCKED',
      exitStatus,
      findings: [output.trim() || `MariaDB 025 verifier exited with status ${exitStatus}`],
    };
  }
  return {
    overallStatus: 'FAILED',
    status: 'FAILED',
    exitStatus,
    findings: [output.trim() || `MariaDB 025 verifier exited with status ${exitStatus}`],
  };
}

function isSyntheticOrSimulatedReport(reportObj) {
  if (!reportObj || typeof reportObj !== 'object') return false;
  if (
    reportObj.synthetic === true ||
    reportObj.isSynthetic === true ||
    reportObj.simulated === true ||
    reportObj.mock === true ||
    reportObj.mocked === true ||
    reportObj.dryRun === true
  ) {
    return true;
  }
  const source = String(reportObj.reportSource || reportObj.source || '').trim().toUpperCase();
  if (source && (source.includes('SYNTHETIC') || source.includes('MOCK') || source.includes('SIMULATED'))) {
    return true;
  }
  const ver = String(reportObj.serverVersion || '');
  if (ver && /(mock|sqlite|synthetic|simulated|fake)/i.test(ver)) {
    return true;
  }
  return false;
}

export function assessReleaseGateStatus(testResult, mariadb025Result) {
  const failGate = (gateStatus, reason) => ({ gateStatus, reason, summary: null });

  if (isSyntheticOrSimulatedReport(testResult) || isSyntheticOrSimulatedReport(mariadb025Result)) {
    return failGate(
      'FAILED',
      'Release blocked: synthetic, simulated, mocked, or dry-run verification reports cannot satisfy the live MariaDB 11.4.13 release gate.'
    );
  }

  if (!testResult || typeof testResult !== 'object') {
    return failGate('FAILED', 'Release blocked: missing or invalid test runner JSON report.');
  }

  const total = Number(testResult.total ?? 0);
  const passed = Number(testResult.passed ?? 0);
  const failed = Number(testResult.failed ?? 0);
  const notExecuted = Number(testResult.notExecuted ?? 0);
  const results = Array.isArray(testResult.results) ? testResult.results : [];

  if (!Number.isFinite(total) || total <= 0) {
    return failGate('FAILED', `Release blocked: invalid total test count (${testResult.total}).`);
  }

  const nonPassingRows = results.filter((r) => !r || r.status !== 'PASSED' || !r.passed);
  const notExecutedRows = results.filter((r) => r && r.status === 'NOT_EXECUTED');
  const blockedRows = results.filter((r) => r && r.status === 'BLOCKED');
  if (failed !== 0 || notExecuted !== 0 || passed !== total || nonPassingRows.length > 0) {
    const sampleIds = nonPassingRows.slice(0, 8).map((r) => `${r?.id || 'UNKNOWN'}:${r?.status || 'UNKNOWN'}`);
    const derivedStatus =
      failed === 0 && blockedRows.length > 0
        ? 'BLOCKED'
        : failed === 0 && (notExecuted > 0 || notExecutedRows.length > 0)
          ? 'NOT_EXECUTED'
          : 'FAILED';
    return failGate(
      derivedStatus,
      `Release blocked: verification incomplete or failed (${passed}/${total} passed, ${failed} failed, ${Math.max(notExecuted, notExecutedRows.length)} not executed; non-passing=${sampleIds.join(', ') || 'none'}).`
    );
  }

  for (const auditId of REQUIRED_WALLET_AUDIT_IDS) {
    const found = results.find((r) => r && r.id === auditId);
    if (!found || found.status !== 'PASSED' || !found.passed) {
      return failGate(
        'FAILED',
        `Release blocked: wallet security audit test ${auditId} failed, was skipped, or was not executed (status=${found?.status || 'MISSING'}).`
      );
    }
  }

  const walletAuditMeta = testResult.walletAuditSummary || {};
  if (
    Number(walletAuditMeta.failed || 0) > 0 ||
    Number(walletAuditMeta.skipped || 0) > 0 ||
    Number(walletAuditMeta.passed || 0) < REQUIRED_WALLET_AUDIT_IDS.length ||
    Number(walletAuditMeta.total || 0) < REQUIRED_WALLET_AUDIT_IDS.length
  ) {
    return failGate(
      'FAILED',
      `Release blocked: wallet security audit suite reported failures, skips, or missing tests: ${JSON.stringify(walletAuditMeta)}`
    );
  }

  const runtimeCfgMeta = testResult.runtimeConfigSummary || {};
  if (
    Number(runtimeCfgMeta.total || 0) < 16 ||
    Number(runtimeCfgMeta.failed || 0) > 0 ||
    Number(runtimeCfgMeta.skipped || 0) > 0 ||
    Number(runtimeCfgMeta.passed || 0) !== Number(runtimeCfgMeta.total || 0)
  ) {
    return failGate(
      'FAILED',
      `Release blocked: runtime config security test suite failed, was skipped, or had unexpected count: ${JSON.stringify(runtimeCfgMeta)}`
    );
  }

  const releaseGateMeta = testResult.releaseGateSummary;
  if (
    releaseGateMeta &&
    (Number(releaseGateMeta.total || 0) < 1 ||
      Number(releaseGateMeta.failed || 0) > 0 ||
      Number(releaseGateMeta.skipped || 0) > 0 ||
      Number(releaseGateMeta.passed || 0) !== Number(releaseGateMeta.total || 0))
  ) {
    return failGate(
      'FAILED',
      `Release blocked: release gate verification suite failed or was skipped: ${JSON.stringify(releaseGateMeta)}`
    );
  }

  const liveMariaDbTest = results.find((r) => r && r.id === 'TEST-163') || null;
  const liveMariaDbStatus = liveMariaDbTest ? String(liveMariaDbTest.status || 'UNKNOWN').toUpperCase() : 'MISSING';
  const liveMariaDbName = liveMariaDbTest ? String(liveMariaDbTest.name || '') : '';
  const liveMariaDbMessage = liveMariaDbTest
    ? String(liveMariaDbTest.details || liveMariaDbTest.message || '')
    : '';
  const liveMariaDbVerified = liveMariaDbStatus === 'PASSED' && Boolean(liveMariaDbTest?.passed);
  if (!liveMariaDbVerified) {
    const derived =
      liveMariaDbStatus === 'NOT_EXECUTED'
        ? 'NOT_EXECUTED'
        : liveMariaDbStatus === 'BLOCKED'
          ? 'BLOCKED'
          : 'FAILED';
    return failGate(
      derived,
      `Release blocked: required live MariaDB verification stage TEST-163 was not executed or failed (status=${liveMariaDbStatus}).`
    );
  }

  const test163CombinedText = `${liveMariaDbName} ${liveMariaDbMessage}`;
  const covers025 = /(?:014\.\.025|014–025|V1[–-]V25|\b025\b|\bV25\b)/i.test(test163CombinedText);
  const onlyOlderMigrations = /(?:014\.\.0(?:15|22|23|24)|V1\.\.V22|\bV22\b)/i.test(test163CombinedText) && !covers025;
  if (onlyOlderMigrations || !covers025) {
    return failGate(
      'FAILED',
      `Release blocked: TEST-163 result does not verify Migration 025 compatibility (${liveMariaDbMessage || liveMariaDbName}).`
    );
  }

  if (!isExactMariaDb11413Version(liveMariaDbMessage)) {
    return failGate(
      'FAILED',
      `Release blocked: TEST-163 must verify MariaDB 11.4.13 (reported: '${liveMariaDbMessage || 'unknown'}').`
    );
  }

  const verMatch = /([0-9]+\.[0-9]+\.[0-9]+-MariaDB[^\s);]*|MariaDB\s+[^\s(;]+)/i.exec(liveMariaDbMessage);
  const liveMariaDbVersion = verMatch ? verMatch[1] : null;

  // Dedicated Migration 025 MariaDB 11.4.13 hardening verifier gate
  if (!mariadb025Result || typeof mariadb025Result !== 'object') {
    return failGate(
      'NOT_EXECUTED',
      'Release blocked: missing Migration 025 MariaDB 11.4.13 verification result (scripts/verifyMariadb025Hardening.ts).'
    );
  }

  const m25Status = String(mariadb025Result.status || '').toUpperCase();
  const m25Overall = String(mariadb025Result.overallStatus || '').toUpperCase();
  if (m25Overall === 'NOT_EXECUTED' || m25Status === 'NOT_EXECUTED') {
    return failGate(
      'NOT_EXECUTED',
      `Release blocked: Migration 025 MariaDB verifier was not executed, blocked, or skipped (overallStatus=${m25Overall || 'MISSING'}, status=${m25Status || 'NONE'}).`
    );
  }

  if (m25Status === 'SKIPPED' || m25Status === 'BLOCKED' || m25Overall === 'BLOCKED' || m25Overall === 'SKIPPED') {
    return failGate(
      'BLOCKED',
      `Release blocked: Migration 025 MariaDB verifier was not executed, blocked, or skipped (overallStatus=${m25Overall || 'MISSING'}, status=${m25Status || 'NONE'}).`
    );
  }

  if (m25Overall !== 'PASSED' || (Array.isArray(mariadb025Result.findings) && mariadb025Result.findings.length > 0)) {
    return failGate(
      'FAILED',
      `Release blocked: Migration 025 MariaDB verifier failed (overallStatus=${m25Overall || 'MISSING'}, findings=${JSON.stringify(mariadb025Result.findings || [])}).`
    );
  }

  if (!isExactMariaDb11413Version(mariadb025Result.serverVersion)) {
    return failGate(
      'FAILED',
      `Release blocked: Migration 025 verifier ran against incorrect database version '${mariadb025Result.serverVersion || 'unknown'}'; expected MariaDB 11.4.13.`
    );
  }

  if (
    Number(mariadb025Result.migrationOrderVerified) !== 25 ||
    mariadb025Result.targetMigration !== '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof'
  ) {
    return failGate(
      'FAILED',
      `Release blocked: Migration 025 verifier did not confirm target migration 025 (${mariadb025Result.targetMigration || 'missing'}).`
    );
  }

  const verificationMode = String(mariadb025Result.verificationMode || '').trim();
  if (verificationMode !== 'LOCAL_DISPOSABLE' && verificationMode !== 'PREPROVISIONED_CPANEL') {
    return failGate(
      'FAILED',
      `Release blocked: Migration 025 verifier reported incorrect or missing database verificationMode '${verificationMode || 'MISSING'}'; expected LOCAL_DISPOSABLE or PREPROVISIONED_CPANEL.`
    );
  }

  const test163ModeMatch = /verificationMode=([A-Z_]+)/.exec(liveMariaDbMessage);
  if (test163ModeMatch && test163ModeMatch[1] !== verificationMode) {
    return failGate(
      'FAILED',
      `Release blocked: verificationMode mismatch between TEST-163 (${test163ModeMatch[1]}) and Migration 025 verifier (${verificationMode}).`
    );
  }

  const requiredSubChecks = [
    ['testA_freshInstall', (s) => s?.status === 'PASSED' && Number(s.appliedCount) === 25 && s.checksumVerified === true && /varchar\(48\)/i.test(String(s.wdrStatusColumnType || ''))],
    ['testB_existingUpgrade', (s) => s?.status === 'PASSED' && s.pre025RecordsPreserved === true && s.checksumVerified === true],
    ['testC_interruptedRecovery', (s) => s?.status === 'PASSED' && s.haltedWithoutResumeFlag === true && s.recoveredWithAllowPartialResume === true && s.checksumVerified === true],
    ['testD_repeatedAndChecksum', (s) => s?.status === 'PASSED' && s.repeatNoOp === true && s.mismatchHalted === true],
    ['testE_mariadbBehavior', (s) => s?.status === 'PASSED' && /STRICT_/i.test(String(s.strictSqlMode || '')) && s.reversalReconciliationStatusSupported === true && /varchar\(48\)/i.test(String(s.wdrStatusColumnType || ''))],
    ['testF_dataIntegrity', (s) => s?.status === 'PASSED' && Number(s.duplicateRaceLedgerRows) === 1 && s.rollbackCleanedIdempotencyRow === true && s.walletInvariantBalanced === true],
  ];

  for (const [key, validator] of requiredSubChecks) {
    const sub = mariadb025Result[key];
    if (!validator(sub)) {
      return failGate(
        'FAILED',
        `Release blocked: Migration 025 verifier check '${key}' failed or is incomplete: ${JSON.stringify(sub ?? null)}`
      );
    }
  }

  const createdDbs = Array.isArray(mariadb025Result.createdDatabases) ? mariadb025Result.createdDatabases : [];
  const droppedDbs = Array.isArray(mariadb025Result.droppedDatabases) ? mariadb025Result.droppedDatabases : [];
  const cleanedDbs = Array.isArray(mariadb025Result.cleanedDatabases) ? mariadb025Result.cleanedDatabases : [];
  const targetDbs = Array.isArray(mariadb025Result.targetDatabases) ? mariadb025Result.targetDatabases : [];

  if (verificationMode === 'LOCAL_DISPOSABLE') {
    const remainingAfterDrop = Array.isArray(mariadb025Result.remainingDatabasesAfterCleanup)
      ? mariadb025Result.remainingDatabasesAfterCleanup
      : [];
    const distinctCreated = new Set(createdDbs);
    const allDroppedPresent = createdDbs.every((dbName) => droppedDbs.includes(dbName));
    if (
      mariadb025Result.cleanupVerified !== true ||
      createdDbs.length < 3 ||
      distinctCreated.size !== createdDbs.length ||
      droppedDbs.length !== createdDbs.length ||
      !allDroppedPresent ||
      remainingAfterDrop.length > 0
    ) {
      return failGate(
        'FAILED',
        `Release blocked: disposable MariaDB database cleanup verification failed (cleanupVerified=${mariadb025Result.cleanupVerified}, created=${createdDbs.length}, dropped=${droppedDbs.length}, remaining=${JSON.stringify(remainingAfterDrop)}).`
      );
    }
  } else {
    // Mode B — PREPROVISIONED_CPANEL: isolation, ownership tracking & object-only cleanup required;
    // DBs must NEVER be created or dropped.
    if (mariadb025Result.isolationVerified !== true) {
      return failGate(
        'FAILED',
        'Release blocked: Mode B database grant isolation was not proven (isolationVerified !== true).'
      );
    }

    if (mariadb025Result.ownershipTrackingComplete !== true) {
      return failGate(
        'FAILED',
        'Release blocked: Mode B object ownership tracking is missing or incomplete (ownershipTrackingComplete !== true).'
      );
    }

    if (mariadb025Result.unexpectedObjectsDetected === true) {
      return failGate(
        'FAILED',
        'Release blocked: unexpected non-verifier-owned database objects were detected during Mode B verification.'
      );
    }

    if (
      targetDbs.length !== 3 ||
      new Set(targetDbs.map((d) => String(d).toLowerCase())).size !== 3
    ) {
      return failGate(
        'FAILED',
        `Release blocked: Mode B requires exactly 3 distinct targetDatabases (got ${JSON.stringify(targetDbs)}).`
      );
    }

    const ownershipMap = mariadb025Result.ownershipTracking;
    if (!ownershipMap || typeof ownershipMap !== 'object' || Array.isArray(ownershipMap)) {
      return failGate(
        'FAILED',
        'Release blocked: Mode B requires a valid ownershipTracking object with per-database evidence for all three target databases.'
      );
    }

    const ownershipKeys = Object.keys(ownershipMap);
    const normalizedOwnershipKeys = new Set(ownershipKeys.map((k) => String(k).toLowerCase()));
    const normalizedTargets = new Set(targetDbs.map((d) => String(d).toLowerCase()));
    if (
      ownershipKeys.length !== 3 ||
      normalizedOwnershipKeys.size !== 3 ||
      ![...normalizedTargets].every((t) => normalizedOwnershipKeys.has(t))
    ) {
      return failGate(
        'FAILED',
        `Release blocked: Mode B ownershipTracking must contain exact entries for the 3 target databases (${JSON.stringify(targetDbs)}), got keys=${JSON.stringify(ownershipKeys)}.`
      );
    }

    for (const dbName of targetDbs) {
      const entry = ownershipMap[dbName];
      const hasValidArrays =
        entry &&
        Array.isArray(entry.tables) &&
        Array.isArray(entry.views) &&
        Array.isArray(entry.triggers) &&
        Array.isArray(entry.procedures) &&
        Array.isArray(entry.functions) &&
        Array.isArray(entry.events) &&
        Array.isArray(entry.incompleteReasons) &&
        entry.incompleteReasons.length === 0;
      if (
        !entry ||
        typeof entry !== 'object' ||
        Array.isArray(entry) ||
        String(entry.database || '').toLowerCase() !== String(dbName).toLowerCase() ||
        entry.initialInventoryCaptured !== true ||
        typeof entry.initialObjectCount !== 'number' ||
        entry.initialObjectCount !== 0 ||
        entry.ownershipComplete !== true ||
        !hasValidArrays
      ) {
        return failGate(
          'FAILED',
          `Release blocked: incomplete or invalid Mode B ownership metadata for '${dbName}': ${JSON.stringify(entry ?? null)}`
        );
      }
    }

    const remainingObjMap = mariadb025Result.remainingObjectsAfterCleanup;
    const distinctTarget = new Set(targetDbs.map((d) => String(d).toLowerCase()));
    const allCleanedPresent = targetDbs.every((dbName) => cleanedDbs.includes(dbName));
    const allRemainingZero =
      remainingObjMap &&
      typeof remainingObjMap === 'object' &&
      targetDbs.length === 3 &&
      targetDbs.every((dbName) => remainingObjMap[dbName] === 0);

    if (
      mariadb025Result.cleanupVerified !== true ||
      targetDbs.length !== 3 ||
      distinctTarget.size !== 3 ||
      createdDbs.length !== 0 ||
      droppedDbs.length !== 0 ||
      cleanedDbs.length !== 3 ||
      !allCleanedPresent ||
      mariadb025Result.preProvisionedDatabasesStillExist !== true ||
      !allRemainingZero
    ) {
      return failGate(
        'FAILED',
        `Release blocked: pre-provisioned cPanel MariaDB object cleanup verification failed (cleanupVerified=${mariadb025Result.cleanupVerified}, target=${targetDbs.length}, created=${createdDbs.length}, dropped=${droppedDbs.length}, cleaned=${cleanedDbs.length}, stillExist=${mariadb025Result.preProvisionedDatabasesStillExist}, remainingObjects=${JSON.stringify(remainingObjMap ?? null)}).`
      );
    }
  }

  return {
    gateStatus: 'PASSED',
    reason: 'All release gate checks passed.',
    summary: {
      gateStatus: 'PASSED',
      total,
      passed,
      failed,
      notExecuted,
      isolationVerified: Boolean(testResult.isolationVerified),
      walletAuditSummary: walletAuditMeta,
      runtimeConfigSummary: runtimeCfgMeta,
      releaseGateSummary: releaseGateMeta || null,
      liveMariaDbStatus,
      liveMariaDbVerified,
      liveMariaDbVersion: mariadb025Result.serverVersion || liveMariaDbVersion,
      liveMariaDbMessage,
      verificationMode,
      modeLabel: mariadb025Result.modeLabel || (verificationMode === 'PREPROVISIONED_CPANEL' ? 'Mode B — Pre-provisioned cPanel test databases' : 'Mode A — Local disposable databases'),
      migration025Verification: {
        overallStatus: 'PASSED',
        verificationMode,
        serverVersion: mariadb025Result.serverVersion,
        targetMigration: mariadb025Result.targetMigration,
        targetDatabases: targetDbs.length > 0 ? targetDbs : createdDbs,
        createdDatabases: createdDbs,
        droppedDatabases: droppedDbs,
        cleanedDatabases: cleanedDbs,
        isolationVerified:
          verificationMode === 'PREPROVISIONED_CPANEL' ? Boolean(mariadb025Result.isolationVerified) : true,
        ownershipTrackingComplete:
          verificationMode === 'PREPROVISIONED_CPANEL' ? Boolean(mariadb025Result.ownershipTrackingComplete) : undefined,
        preProvisionedDatabasesStillExist:
          verificationMode === 'PREPROVISIONED_CPANEL' ? Boolean(mariadb025Result.preProvisionedDatabasesStillExist) : undefined,
        droppedObjectsCount:
          verificationMode === 'PREPROVISIONED_CPANEL' ? Number(mariadb025Result.droppedObjectsCount || 0) : undefined,
        remainingObjectsAfterCleanup:
          verificationMode === 'PREPROVISIONED_CPANEL' ? mariadb025Result.remainingObjectsAfterCleanup : undefined,
        cleanupVerified: true,
      },
      timestamp: testResult.timestamp,
    },
  };
}

export function evaluateReleaseGate(testResult, mariadb025Result) {
  const assessment = assessReleaseGateStatus(testResult, mariadb025Result);
  if (assessment.gateStatus !== 'PASSED' || !assessment.summary) {
    throw new Error(assessment.reason);
  }
  return assessment.summary;
}

function resolveMariadbCliArgs(env = process.env) {
  const rawMode = String(env.AURUM_MARIADB_TEST_MODE || env.MARIADB_TEST_MODE || '').trim().toLowerCase();
  const hasAnyPreProvisionedEnv = Boolean(
    String(env.AURUM_MARIADB_TEST_DB_FRESH || env.MARIADB_TEST_DB_FRESH || '').trim() ||
    String(env.AURUM_MARIADB_TEST_DB_UPGRADE || env.MARIADB_TEST_DB_UPGRADE || '').trim() ||
    String(env.AURUM_MARIADB_TEST_DB_INTERRUPT || env.MARIADB_TEST_DB_INTERRUPT || '').trim()
  );
  const isModeB = ['preprovisioned', 'pre-provisioned', 'pre_provisioned', 'cpanel-preprovisioned', 'preprovisioned_cpanel'].includes(rawMode);
  if (isModeB) {
    const args = ['--mode=preprovisioned'];
    if (String(env.AURUM_MARIADB_TEST_CONFIRM_DEDICATED || '').trim().toLowerCase() === 'true') {
      args.push('--confirm-preprovisioned-test-dbs');
    }
    return args;
  }
  if (rawMode) {
    return [`--mode=${rawMode}`, '--confirm-disposable'];
  }
  if (hasAnyPreProvisionedEnv) {
    return [];
  }
  return ['--mode=local-disposable', '--confirm-disposable'];
}

function runChecksAndBuild() {
  const tsxCliPath = path.resolve(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  console.log('[AURUM-RELEASE] 1/6 Running TypeScript lint (npm run lint)...');
  execSync('npm run lint', { cwd: ROOT, stdio: 'inherit' });

  console.log('[AURUM-RELEASE] 2/6 Running automated test suite (npm test)...');
  const rawTestOutput = execSync('npx tsx src/server/runTestsCli.ts', {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
  });
  const testResult = parseTestRunnerJsonSummary(rawTestOutput);

  const mariaArgs = resolveMariadbCliArgs(process.env);
  console.log(`[AURUM-RELEASE] 3/6 Running MariaDB 11.4.13 Migration 025 verifier (${mariaArgs.join(' ') || 'explicit-mode-check'})...`);
  const mariaProc = spawnSync(
    process.execPath,
    [tsxCliPath, path.resolve(ROOT, 'scripts', 'verifyMariadb025Hardening.ts'), ...mariaArgs],
    {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    }
  );
  const mariaCombined = `${mariaProc.stdout || ''}\n${mariaProc.stderr || ''}`;
  const mariadb025Result = parseMariadb025Report(mariaCombined, mariaProc.status ?? 1);

  const summary = evaluateReleaseGate(testResult, mariadb025Result);

  console.log(
    `[AURUM-RELEASE] Tests verified: ${summary.passed}/${summary.total} passed, 0 failed, 0 not executed (Wallet Audit: ${REQUIRED_WALLET_AUDIT_IDS.length}/${REQUIRED_WALLET_AUDIT_IDS.length} PASSED, Runtime Config: ${summary.runtimeConfigSummary.passed}/${summary.runtimeConfigSummary.total} PASSED, Live MariaDB 11.4.13 Migration 025 [${summary.verificationMode}]: PASSED).`
  );

  console.log('[AURUM-RELEASE] 4/6 Running production client + server build (npm run build)...');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });

  const distIndex = path.join(ROOT, 'dist', 'index.html');
  const serverBundle = path.join(ROOT, 'dist-server', 'server.cjs');
  if (!fs.existsSync(distIndex) || !fs.existsSync(serverBundle)) {
    throw new Error('Production build missing dist/index.html or dist-server/server.cjs.');
  }

  return summary;
}

function buildManifestMarkdown(ctx) {
  const pkgLines = ctx.packageRecords
    ? ctx.packageRecords
        .map(
          (p) =>
            `| \`${p.fileName}\` | ${p.bytes.toLocaleString()} bytes | \`${p.sha256}\` |`
        )
        .join('\n')
    : [
        `| \`aurum-cpanel-release-v${ctx.version}.zip\` | Computed upon archive packaging | See \`releases/v${ctx.version}/CHECKSUMS.sha256\` |`,
        `| \`aurum-development-complete-v${ctx.version}.zip\` | Computed upon archive packaging | See \`releases/v${ctx.version}/CHECKSUMS.sha256\` |`,
        `| \`aurum-db-migrations-v${ctx.version}.zip\` | Computed upon archive packaging | See \`releases/v${ctx.version}/CHECKSUMS.sha256\` |`,
      ].join('\n');

  const sqlLines = ctx.migrationChecksums
    .map((m) => `| \`${m.file}\` | \`${m.sha256}\` |`)
    .join('\n');

  const verMode = ctx.testSummary.verificationMode || ctx.testSummary.migration025Verification?.verificationMode || 'NOT_EXECUTED';
  const cleanupSummaryText =
    verMode === 'PREPROVISIONED_CPANEL'
      ? `Mode B (PREPROVISIONED_CPANEL): cleaned objects in ${(ctx.testSummary.migration025Verification?.cleanedDatabases || []).length}/3 dedicated test DBs (0 remaining objects; pre-provisioned databases preserved)`
      : `Mode A (LOCAL_DISPOSABLE): dropped ${(ctx.testSummary.migration025Verification?.droppedDatabases || []).length}/${(ctx.testSummary.migration025Verification?.createdDatabases || []).length} disposable test databases`;

  const mariaDbBadge = ctx.testSummary.liveMariaDbVerified
    ? `**Live MariaDB 11.4.13 Verification (\`TEST-163\` & \`verify:mariadb025\`):** PASSED on \`${ctx.testSummary.liveMariaDbVersion || '11.4.13-MariaDB'}\` (Mode: \`${verMode}\`)`
    : `**Live MariaDB 11.4.13 Verification (\`TEST-163\` & \`verify:mariadb025\`):** ${ctx.testSummary.liveMariaDbStatus || 'NOT_EXECUTED'} (not executed against a live MariaDB 11.4.13 server in this run)`;

  const mariaDbLimitationBullet = ctx.testSummary.liveMariaDbVerified
    ? `- Live MariaDB 11.4.13 verification (\`TEST-163\` and Migration 025 verifier) **PASSED** against \`${ctx.testSummary.liveMariaDbVersion || '11.4.13-MariaDB'}\` covering \`V1–V25\` (25/25 checksums), fresh install + V24 upgrade + interrupted migration recovery, wallet balance/ledger preservation, \`VARCHAR(48)\` withdrawal status/events, idempotency/concurrency/rollback, and verified cleanup (${cleanupSummaryText}). Production deployment still requires an authorized maintenance window, a verified \`mysqldump\` backup, and running \`db/pre_migration_022_report.sql\` before applying pending migrations.`
    : `- **Live MariaDB 11.4.13 verification (\`TEST-163\` and Migration 025 verifier) was NOT EXECUTED** (${ctx.testSummary.liveMariaDbStatus}: \`AURUM_MARIADB_TEST_HOST\` was not configured). Only static DDL parity, plan ordering, SHA-256 checksums (\`TEST-164\`, \`TEST-165\`), and isolated SQLite integration assertions were executed here. Live execution on MariaDB 11.4.13 (Mode A or cPanel Mode B) and running \`db/pre_migration_022_report.sql\` remain mandatory prerequisites before staging or production deployment.`;

  return `# AURUM Platform — Release Manifest (v${ctx.version})

- **Release Version:** \`v${ctx.version}\`
- **Previous Version:** \`v${ctx.previousVersion}\`
- **Release Date:** \`${ctx.releaseDate}\`
- **Latest Schema Migration:** \`${ctx.latestMigration}\` (\`V1–V${ctx.migrationChecksums.length}\`)
- **Required Verified Database Version:** \`MariaDB 11.4.13\`
- **Verification Mode Used:** \`${verMode}\`
- **Build Status:** PASSED (\`vite build\` + \`esbuild --platform=node --target=node20 --format=cjs\`)
- **Lint Status:** PASSED (\`tsc --noEmit\`)
- **Test Results:** ${ctx.testSummary.notExecuted ? `PARTIAL (${ctx.testSummary.passed}/${ctx.testSummary.total} passed, ${ctx.testSummary.failed} failed, ${ctx.testSummary.notExecuted} NOT_EXECUTED)` : `PASSED (${ctx.testSummary.passed}/${ctx.testSummary.total} passed, ${ctx.testSummary.failed} failed, 0 not executed, isolated=${ctx.testSummary.isolationVerified})`}
- ${mariaDbBadge}

## Summary of Changes
${ctx.summary}

## Core Runtime & Modified Source Areas
- Authoritative versioning & metadata: \`package.json\`, \`package-lock.json\`, \`src/version.ts\`, \`release-metadata.json\`, \`CHANGELOG.md\`
- DRC Market Config & Trilingual i18n (FR / EN / LN): \`src/config/market.ts\`, \`src/i18n/LanguageContext.tsx\`, \`src/i18n/translations.ts\`, \`src/i18n/locales/*.ts\`, \`src/server/i18n.ts\`
- Server, RBAC, Referrals, Wallets & Database: \`server.ts\`, \`src/server/routes.ts\`, \`src/server/referralService.ts\`, \`src/server/rbacService.ts\`, \`src/server/rbacCatalog.ts\`, \`src/server/businessDirectoryService.ts\`, \`src/server/companyFundingService.ts\`, \`src/server/walletService.ts\`, \`src/server/idempotency.ts\`, \`src/server/db.ts\`, \`src/server/dbMysql.ts\`, \`src/server/mariadbTestPolicy.ts\`, \`src/server/mariadb025Verifier.ts\`, \`scripts/verifyMariadb025Hardening.ts\`, \`src/server/seed.ts\`, \`src/server/tests.ts\`, \`src/server/rbacTests.ts\`, \`src/server/bilingualTests.ts\`
- Frontend & Admin Governance: \`src/App.tsx\`, \`src/api.ts\`, \`src/types.ts\`, \`src/hooks/usePermissions.ts\`, \`src/components/rbac/PermissionGate.tsx\`, \`src/components/AdminSidebarConfig.ts\`, \`src/components/AdminRolesPermissionsTab.tsx\`, \`src/components/AdminDashboard.tsx\`, \`src/components/AdminReferralsTab.tsx\`, \`src/components/ReferralDashboardSection.tsx\`, \`src/components/AuthModal.tsx\`, \`src/components/Navbar.tsx\`, \`src/components/PublicLanding.tsx\`, \`src/components/BusinessDirectorySection.tsx\`, \`src/components/MemberDashboard.tsx\`, \`src/components/MemberWalletSection.tsx\`, \`src/components/ClientDashboard.tsx\`, \`src/components/AdminDirectoryTab.tsx\`, \`src/components/AdminWalletsTab.tsx\`
- Database Migrations, Pre-Migration Audit & Docs: \`db/migrations/011_*.sql\` through \`db/migrations/027_*.sql\`, \`db/pre_migration_022_report.sql\`, \`db/MIGRATION_CHECKSUMS.sha256\`, \`db/MIGRATION_README.txt\`, \`DEPLOYMENT_CPANEL.md\`

## Release Packages & Checksums
| Package Filename | Size | SHA-256 Checksum |
| --- | --- | --- |
${pkgLines}

## Database Migration Checksums (V1–V${ctx.migrationChecksums.length})
| SQL File | SHA-256 Checksum |
| --- | --- |
${sqlLines}

## Deployment Instructions (Staging / Authorized Production Window)
1. Back up the MariaDB database (\`mysqldump --single-transaction --routines --triggers\`) and preserve existing \`.env\` and \`uploads/deposit-evidence/\`.
2. Run \`db/pre_migration_022_report.sql\` read-only to review RWF/CDF/USD/unknown/conflict counts before applying Migration 022.
3. Stop the Node.js application in cPanel **Setup Node.js App** without deleting it.
4. Extract \`aurum-cpanel-release-v${ctx.version}.zip\` and copy \`dist/\`, \`dist-server/\`, \`db/\`, \`app.js\`, \`migrate.js\`, \`package.json\`, \`package-lock.json\`, \`DEPLOYMENT_CPANEL.md\`, \`release-metadata.json\`, \`RELEASE_MANIFEST.md\`, and \`CHANGELOG.md\` (never delete \`uploads/\`).
5. Activate Node.js 20 virtualenv and run \`npm ci --omit=dev\`.
6. Run \`node migrate.js --status\` and \`node migrate.js --dry-run\` (read-only), then \`node migrate.js --apply\` during the maintenance window.
7. Start the Node.js application and verify \`/api/health\` returns \`"version":"${ctx.version}"\`.

## Rollback Instructions
1. Stop the Node.js application in cPanel.
2. Restore the previous release archive from \`releases/v${ctx.previousVersion}/\` (or pre-release backup tarball) while keeping \`.env\` and \`uploads/\` intact.
3. Run \`npm ci --omit=dev\` and restore the pre-upgrade database backup only if reverting schema/data changes is explicitly required.
4. Restart the application in cPanel.

## Known Limitations & Operational Prerequisites
${mariaDbLimitationBullet}
- Historical CDF/RWF records, legacy campaign \`ref_camp_default\`, and any \`UNKNOWN\`/\`REQUIRES_REVIEW\`/\`CONFLICT_REQUIRES_REVIEW\` historical referral records remain preserved untouched and fail closed on new USD approval/disbursement actions until reconciled manually.
- Demo marketplace, demo navigation, demo accounts, and \`ROLE_DEMO_ADMIN\` are permanently removed/deactivated (Migrations 021–022).
- Company Funding 3-way separation of duties requires at least **3 distinct active** \`ROLE_FINANCE_ADMIN\` / \`ROLE_SUPER_ADMIN\` accounts in production.
`;
}

function buildZipArchives(version, releaseDir) {
  const cpanelZip = path.join(releaseDir, `aurum-cpanel-release-v${version}.zip`);
  const devZip = path.join(releaseDir, `aurum-development-complete-v${version}.zip`);
  const sqlZip = path.join(releaseDir, `aurum-db-migrations-v${version}.zip`);

  const pyScript = `
import os, sys, zipfile

root = sys.argv[1]
cpanel_zip = sys.argv[2]
dev_zip = sys.argv[3]
sql_zip = sys.argv[4]

FORBIDDEN_EXTS = ('.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3', '.zip', '.log')

def is_env_secret(rel):
    base = os.path.basename(rel)
    if base == '.env' or (base.startswith('.env.') and base != '.env.example'):
        return True
    if base.startswith('staging_demo_credentials'):
        return True
    return False

def add_file(zf, rel):
    full = os.path.join(root, rel)
    if os.path.isfile(full):
        zf.write(full, rel)

def add_tree(zf, rel_dir, exclude_fn=None):
    base_dir = os.path.join(root, rel_dir)
    if not os.path.isdir(base_dir):
        return
    for dirpath, dirnames, filenames in os.walk(base_dir):
        dirnames[:] = sorted([d for d in dirnames if d not in ('node_modules', '.git', 'releases', 'backups', '__pycache__')])
        for fn in sorted(filenames):
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace('\\\\', '/')
            if is_env_secret(rel) or rel.endswith(FORBIDDEN_EXTS) or fn == '.DS_Store':
                continue
            if exclude_fn and exclude_fn(rel):
                continue
            zf.write(full, rel)

# 1. cPanel Production Release ZIP
with zipfile.ZipFile(cpanel_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    add_tree(zf, 'dist')
    add_file(zf, 'dist-server/server.cjs')
    for f in (
        'app.js', 'migrate.js', 'package.json', 'package-lock.json',
        'DEPLOYMENT_CPANEL.md', 'CHANGELOG.md', 'RELEASE_MANIFEST.md',
        'release-metadata.json', '.env.example'
    ):
        add_file(zf, f)
    add_tree(zf, 'db')

# 2. Development Complete Source ZIP
with zipfile.ZipFile(dev_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    add_tree(zf, 'src')
    add_tree(zf, 'scripts')
    add_tree(zf, 'db')
    for f in (
        'server.ts', 'app.js', 'migrate.js', 'index.html', 'metadata.json',
        'tsconfig.json', 'vite.config.mts', 'package.json', 'package-lock.json',
        '.env.example', '.gitignore', 'README.md', 'DEPLOYMENT_CPANEL.md',
        'CHANGELOG.md', 'RELEASE_MANIFEST.md',
        'release-metadata.json'
    ):
        add_file(zf, f)

# 3. Database Migrations ZIP
with zipfile.ZipFile(sql_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    add_tree(zf, 'db')
    add_file(zf, 'RELEASE_MANIFEST.md')
    add_file(zf, 'release-metadata.json')
`;

  execFileSync('python3', ['-c', pyScript, ROOT, cpanelZip, devZip, sqlZip], { stdio: 'inherit' });
  return { cpanelZip, devZip, sqlZip };
}

function verifyArchives(version, { cpanelZip, devZip, sqlZip }) {
  for (const zp of [cpanelZip, devZip, sqlZip]) {
    execFileSync('unzip', ['-t', '-qq', zp], { stdio: 'inherit' });
  }

  const pyVerify = `
import json, sys, zipfile

version = sys.argv[1]
cpanel_zip, dev_zip, sql_zip = sys.argv[2], sys.argv[3], sys.argv[4]

def inspect_zip(path):
    legacy_demo_secret = 'Aurum' + 'DemoKin' + '2026!'
    with zipfile.ZipFile(path, 'r') as zf:
        names = zf.namelist()
        bad = [
            n for n in names
            if n.endswith(('.db', '.sqlite', '.sqlite3', '.zip'))
            or n.split('/')[-1] == '.env'
            or (n.split('/')[-1].startswith('.env.') and n.split('/')[-1] != '.env.example')
            or 'staging_demo_credentials' in n
            or 'node_modules/' in n
            or n.startswith('releases/')
        ]
        if bad:
            raise RuntimeError(f"Forbidden files in {path}: {bad}")
        for n in names:
            if n.endswith(('.ts', '.tsx', '.js', '.cjs', '.mjs', '.sql', '.md', '.json', '.example', '.txt', '.css', '.html')):
                content = zf.read(n).decode('utf-8', errors='ignore')
                if legacy_demo_secret in content:
                    raise RuntimeError(f"Forbidden hardcoded demo password found inside {path} -> {n}")
                if path == cpanel_zip and (n.startswith('dist/') or n == 'dist-server/server.cjs'):
                    for forbidden in ('Demo Env & Tasks', 'MEMBERS_DEMO', 'OVERVIEW_DEMO', 'REVIEWS_DEMO', 'demoSwitcherEnabled', 'demoMarketplaceEnabled'):
                        if forbidden in content:
                            raise RuntimeError(f"Forbidden active demo symbol '{forbidden}' leaked into {path} -> {n}")
        pkg = None
        if 'package.json' in names:
            pkg = json.loads(zf.read('package.json').decode('utf-8'))
            if pkg.get('version') != version:
                raise RuntimeError(f"package.json version mismatch in {path}: {pkg.get('version')} != {version}")
        return names

V11_TO_V27 = (
    'db/migrations/011_company_funding_workflow.sql',
    'db/migrations/012_drc_localization_demo_marketplace.sql',
    'db/migrations/013_drc_launch_demo_directory_ledger.sql',
    'db/migrations/014_v122_security_rbac_directory_reconciliation.sql',
    'db/migrations/015_wallet_membership_checkout.sql',
    'db/migrations/016_database_driven_rbac_and_audit.sql',
    'db/migrations/017_user_language_and_bilingual_content.sql',
    'db/migrations/018_departments_and_departmental_rbac.sql',
    'db/migrations/019_department_history_and_campaign_bilingual.sql',
    'db/migrations/020_user_management_password_reset_rbac_delegation.sql',
    'db/migrations/021_usd_only_and_remove_demo.sql',
    'db/migrations/022_usd_referral_accounting_and_hardening.sql',
    'db/migrations/023_member_deposits_and_wallet_reconciliation.sql',
    'db/migrations/024_clean_usd_referral_schema.sql',
    'db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql',
    'db/migrations/026_wallet_credit_approval_mode.sql',
    'db/migrations/027_remove_wallet_credit_approval_mode.sql',
)

c_names = inspect_zip(cpanel_zip)
for req in ('dist/index.html', 'dist-server/server.cjs', 'app.js', 'migrate.js', 'package.json', 'package-lock.json', 'db/mysql_migration.sql', *V11_TO_V27, 'db/pre_migration_022_report.sql', 'db/MIGRATION_CHECKSUMS.sha256', 'RELEASE_MANIFEST.md', 'DEPLOYMENT_CPANEL.md'):
    if req not in c_names:
        raise RuntimeError(f"Missing {req} in {cpanel_zip}")
if any(n.startswith('src/') or n == 'server.ts' for n in c_names):
    raise RuntimeError(f"Development source unexpectedly leaked into {cpanel_zip}")

d_names = inspect_zip(dev_zip)
for req in ('src/version.ts', 'src/server/runtimeConfig.ts', 'src/server/idempotency.ts', 'src/server/mariadbTestPolicy.ts', 'src/server/mariadb025Verifier.ts', 'scripts/verifyMariadb025Hardening.ts', 'src/config/market.ts', 'src/i18n/translations.ts', 'src/server/referralService.ts', 'src/server/rbacService.ts', 'src/server/rbacCatalog.ts', 'src/server/rbacTests.ts', 'src/server/bilingualTests.ts', 'src/server/businessDirectoryService.ts', 'src/server/companyFundingService.ts', 'src/server/walletService.ts', 'src/components/admin/UserManagement.tsx', 'src/components/AuthModal.tsx', 'src/components/AdminRolesPermissionsTab.tsx', 'src/components/AdminSidebarConfig.ts', 'src/components/AdminReferralsTab.tsx', 'src/components/ReferralDashboardSection.tsx', 'src/components/AdminDirectoryTab.tsx', 'src/components/BusinessDirectorySection.tsx', 'src/components/MemberWalletSection.tsx', 'src/components/AdminWalletsTab.tsx', 'scripts/release.mjs', 'server.ts', 'package.json', *V11_TO_V27, 'db/pre_migration_022_report.sql', 'RELEASE_MANIFEST.md'):
    if req not in d_names:
        raise RuntimeError(f"Missing {req} in {dev_zip}")
if any(n.startswith('dist/') or n.startswith('dist-server/') for n in d_names):
    raise RuntimeError(f"Compiled build artifacts unexpectedly leaked into {dev_zip}")

s_names = inspect_zip(sql_zip)
for req in ('db/mysql_migration.sql', 'db/migrations/002_phase1_external_clients_funding.sql', *V11_TO_V27, 'db/pre_migration_022_report.sql', 'db/MIGRATION_CHECKSUMS.sha256', 'db/MIGRATION_README.txt', 'RELEASE_MANIFEST.md'):
    if req not in s_names:
        raise RuntimeError(f"Missing {req} in {sql_zip}")
print("ZIP_VERIFICATION_OK")
`;

  execFileSync('python3', ['-c', pyVerify, version, cpanelZip, devZip, sqlZip], { stdio: 'inherit' });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgPath = path.join(ROOT, 'package.json');
  const currentPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const currentVersion = currentPkg.version;
  const nextVersion = opts.explicitVersion || bumpSemver(currentVersion, opts.bump);
  parseSemver(nextVersion);

  const releaseDir = path.join(ROOT, 'releases', `v${nextVersion}`);
  if (fs.existsSync(releaseDir) && !opts.force) {
    throw new Error(
      `Release directory releases/v${nextVersion} already exists. Bump version or supply --version=<next> so prior releases are never overwritten.`
    );
  }

  const releaseDate = new Date().toISOString().slice(0, 10);
  const latestMigration = extractLatestMigrationVersion();
  const prevMetaPath = path.join(ROOT, 'release-metadata.json');
  const prevMeta = fs.existsSync(prevMetaPath) ? JSON.parse(fs.readFileSync(prevMetaPath, 'utf8')) : null;
  const previousVersion =
    nextVersion === currentVersion
      ? prevMeta?.version && prevMeta.version !== nextVersion
        ? prevMeta.version
        : prevMeta?.previousVersion || '1.0.0'
      : currentVersion;

  const summary =
    opts.summary ||
    `AURUM v${nextVersion}: MariaDB 11.4.13 Migration 025 cPanel verification compatibility, explicit Mode A (LOCAL_DISPOSABLE) and Mode B (PREPROVISIONED_CPANEL) safety policy, transactional idempotency & withdrawal reversal proof, and fail-closed release-gate enforcement.`;

  const trackedFiles = [
    path.join(ROOT, 'package.json'),
    path.join(ROOT, 'package-lock.json'),
    path.join(ROOT, 'src', 'version.ts'),
    path.join(ROOT, 'CHANGELOG.md'),
    path.join(ROOT, 'db', 'MIGRATION_CHECKSUMS.sha256'),
    path.join(ROOT, 'release-metadata.json'),
    path.join(ROOT, 'RELEASE_MANIFEST.md'),
  ];
  const fileBackups = trackedFiles.map((filePath) => ({
    filePath,
    existed: fs.existsSync(filePath),
    content: fs.existsSync(filePath) ? fs.readFileSync(filePath) : null,
  }));

  try {
    console.log(`[AURUM-RELEASE] Preparing release v${nextVersion} (previous: v${previousVersion})...`);
    updatePackageManifests(nextVersion);
    writeVersionTs({ version: nextVersion, previousVersion, releaseDate, latestMigration });
    const migrationChecksums = updateMigrationChecksums();
    updateChangelog({ version: nextVersion, releaseDate, summary });

    const testSummary = runChecksAndBuild();

    // Write initial release-metadata & manifest before zipping so both inside-ZIP manifest and metadata match version/tests/migrations
    const initialMeta = {
      version: nextVersion,
      previousVersion,
      releaseDate,
      latestMigration,
      summary,
      buildStatus: 'PASSED',
      lintStatus: 'PASSED',
      testSummary,
      packages: {
        cpanel: { fileName: `aurum-cpanel-release-v${nextVersion}.zip` },
        development: { fileName: `aurum-development-complete-v${nextVersion}.zip` },
        migrations: { fileName: `aurum-db-migrations-v${nextVersion}.zip` },
      },
      history: prevMeta?.history || [],
    };
    fs.writeFileSync(prevMetaPath, JSON.stringify(initialMeta, null, 2) + '\n', 'utf8');
    fs.writeFileSync(
      path.join(ROOT, 'RELEASE_MANIFEST.md'),
      buildManifestMarkdown({
        version: nextVersion,
        previousVersion,
        releaseDate,
        latestMigration,
        summary,
        testSummary,
        migrationChecksums,
        packageRecords: null,
      }),
      'utf8'
    );

    fs.mkdirSync(releaseDir, { recursive: true });
    console.log(`[AURUM-RELEASE] 5/6 Generating versioned ZIP archives in releases/v${nextVersion}/...`);
    const zipPaths = buildZipArchives(nextVersion, releaseDir);

    console.log('[AURUM-RELEASE] 6/6 Verifying ZIP integrity, contents & computing SHA-256 checksums...');
    verifyArchives(nextVersion, zipPaths);

    const packageRecords = [
      { key: 'cpanel', fileName: path.basename(zipPaths.cpanelZip), fullPath: zipPaths.cpanelZip },
      { key: 'development', fileName: path.basename(zipPaths.devZip), fullPath: zipPaths.devZip },
      { key: 'migrations', fileName: path.basename(zipPaths.sqlZip), fullPath: zipPaths.sqlZip },
    ].map((item) => ({
      key: item.key,
      fileName: item.fileName,
      bytes: fs.statSync(item.fullPath).size,
      sha256: sha256File(item.fullPath),
    }));

    fs.writeFileSync(
      path.join(releaseDir, 'CHECKSUMS.sha256'),
      packageRecords.map((p) => `${p.sha256}  ${p.fileName}`).join('\n') + '\n',
      'utf8'
    );

    const finalManifest = buildManifestMarkdown({
      version: nextVersion,
      previousVersion,
      releaseDate,
      latestMigration,
      summary,
      testSummary,
      migrationChecksums,
      packageRecords,
    });
    fs.writeFileSync(path.join(releaseDir, 'RELEASE_MANIFEST.md'), finalManifest, 'utf8');
    fs.writeFileSync(path.join(ROOT, 'RELEASE_MANIFEST.md'), finalManifest, 'utf8');

    const historyEntry = {
      version: nextVersion,
      releaseDate,
      summary,
      packages: Object.fromEntries(
        packageRecords.map((p) => [p.key, { fileName: p.fileName, sizeBytes: p.bytes, sha256: p.sha256 }])
      ),
    };
    const updatedHistory = [
      historyEntry,
      ...(prevMeta?.history || []).filter((h) => h.version !== nextVersion),
    ];
    const finalMeta = {
      ...initialMeta,
      packages: historyEntry.packages,
      history: updatedHistory,
    };
    fs.writeFileSync(prevMetaPath, JSON.stringify(finalMeta, null, 2) + '\n', 'utf8');

    console.log('\n[AURUM-RELEASE] SUCCESS');
    console.log(JSON.stringify({ version: nextVersion, previousVersion, releaseDate, packages: packageRecords }, null, 2));
  } catch (err) {
    for (const snap of fileBackups) {
      try {
        if (snap.existed && snap.content !== null) {
          fs.writeFileSync(snap.filePath, snap.content);
        } else if (!snap.existed && fs.existsSync(snap.filePath)) {
          fs.unlinkSync(snap.filePath);
        }
      } catch {
        // best-effort rollback
      }
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
