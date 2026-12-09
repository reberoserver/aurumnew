/**
 * AURUM V27 release gate.
 *
 * Validates a machine-generated verification report. This module deliberately
 * performs no database writes and never runs migrations. The report producer
 * must collect evidence from an isolated MariaDB 11.4.13 test environment.
 */

export const V27_TARGET =
  '2026.12.08_v27_remove_wallet_credit_approval_mode';

const REQUIRED_PRESERVED_SETTINGS = [
  'WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL',
  'WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS',
];

const REQUIRED_RECORD_GROUPS = [
  'wallets',
  'wallet_transactions',
  'wallet_adjustment_requests',
  'audit_logs',
  'admin_audit_logs',
];

function fail(message) {
  throw new Error(`[AURUM-V27-RELEASE-GATE] ${message}`);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Expected report contract:
 * {
 *   reportSource: 'LIVE_MARIADB_EXECUTION',
 *   serverVersion: '11.4.13-MariaDB...',
 *   targetMigration: V27_TARGET,
 *   appliedMigrations: [{ version, ordinal, checksum, manifestChecksum }],
 *   v24Archive: { status: 'VERIFIED', digestVerified: true },
 *   settings: { WALLET_CREDIT_APPROVAL_MODE: false, ... },
 *   manualCreditPolicy: { queued: true, superAdminOnly: true },
 *   recordsBefore: { wallets, wallet_transactions, ... },
 *   recordsAfter:  { wallets, wallet_transactions, ... }
 * }
 */
export function evaluateV27ReleaseGate(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    fail('Missing structured verification report.');
  }
  if (report.reportSource !== 'LIVE_MARIADB_EXECUTION') {
    fail('Report is not from live MariaDB execution.');
  }
  if (!/^11\.4\.13(?:[-+].*)?$/.test(String(report.serverVersion || ''))) {
    fail(`Expected MariaDB 11.4.13; received ${report.serverVersion || 'unknown'}.`);
  }
  if (report.targetMigration !== V27_TARGET) {
    fail(`Expected latest migration ${V27_TARGET}.`);
  }

  const migrations = report.appliedMigrations;
  if (!Array.isArray(migrations) || migrations.length !== 27) {
    fail('Expected exactly 27 applied migrations in the verification report.');
  }
  const versions = migrations.map((item) => item?.version);
  const orderedAndVerified = migrations.every((item, index) =>
    item &&
    item.ordinal === index + 1 &&
    typeof item.version === 'string' &&
    /^[a-f0-9]{64}$/i.test(String(item.checksum || '')) &&
    /^[a-f0-9]{64}$/i.test(String(item.manifestChecksum || '')) &&
    item.checksum.toLowerCase() === item.manifestChecksum.toLowerCase()
  );
  if (new Set(versions).size !== 27 || !orderedAndVerified) {
    fail('Migration list has gaps, duplicates, incorrect ordering, missing checksum evidence, or checksum mismatches.');
  }
  if (versions[26] !== V27_TARGET) {
    fail('V27 is not the final migration in the verified migration sequence.');
  }

  if (report.v24Archive?.status !== 'VERIFIED' || report.v24Archive?.digestVerified !== true) {
    fail('V24 referral archive integrity was not verified.');
  }

  const settings = report.settings;
  if (!settings || settings.WALLET_CREDIT_APPROVAL_MODE !== false) {
    fail('Obsolete WALLET_CREDIT_APPROVAL_MODE setting is still present or was not checked.');
  }
  for (const key of REQUIRED_PRESERVED_SETTINGS) {
    if (settings[key] !== true) fail(`Required financial control setting missing: ${key}.`);
  }

  if (
    report.manualCreditPolicy?.queued !== true ||
    report.manualCreditPolicy?.superAdminOnly !== true
  ) {
    fail('Manual credits are not proven to require queued Super Admin approval.');
  }

  const before = report.recordsBefore;
  const after = report.recordsAfter;
  if (!before || !after) fail('Before/after financial record inventories are required.');
  for (const group of REQUIRED_RECORD_GROUPS) {
    if (!isCount(before[group]) || !isCount(after[group])) {
      fail(`Missing valid before/after record counts for ${group}.`);
    }
    if (before[group] !== after[group]) {
      fail(`Financial record count changed during V27 verification: ${group}.`);
    }
  }

  return {
    status: 'PASSED',
    targetMigration: V27_TARGET,
    migrationCount: 27,
    serverVersion: report.serverVersion,
    checks: [
      'MariaDB 11.4.13',
      'V1-V27 migration order and checksums',
      'V24 archive digest',
      'obsolete approval-mode setting removed',
      'reversal and dual-approval threshold settings preserved',
      'manual credits require queued Super Admin approval',
      'financial record counts preserved',
    ],
  };
}
