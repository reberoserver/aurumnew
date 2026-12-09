import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateV27ReleaseGate, EXPECTED_V27_MANIFEST, V27_TARGET } from './v27ReleaseGate.mjs';

// Unit-test fixture only. This is not live release evidence.
function passingReport() {
  return {
    reportSource: 'LIVE_MARIADB_EXECUTION',
    serverVersion: '11.4.13-MariaDB-ubu2404',
    targetMigration: V27_TARGET,
    appliedMigrations: EXPECTED_V27_MANIFEST.map((entry, index) => ({
      version: index === 26 ? V27_TARGET : `migration-${String(index + 1).padStart(3, '0')}`,
      ordinal: index + 1,
      file: entry.file,
      checksum: entry.sha256,
      manifestChecksum: entry.sha256,
    })),
    v24Archive: { status: 'VERIFIED', digestVerified: true },
    settings: {
      WALLET_CREDIT_APPROVAL_MODE_PRESENT: false,
      WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL: true,
      WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS: '25000',
    },
    manualCreditPolicy: { queued: true, superAdminOnly: true },
    recordsBefore: {
      wallets: 3, wallet_transactions: 12, wallet_adjustment_requests: 2,
      audit_logs: 18, admin_audit_logs: 2,
    },
    recordsAfter: {
      wallets: 3, wallet_transactions: 12, wallet_adjustment_requests: 2,
      audit_logs: 18, admin_audit_logs: 2,
    },
  };
}

test('V27 gate accepts a complete internally consistent report fixture', () => {
  const result = evaluateV27ReleaseGate(passingReport());
  assert.equal(result.status, 'PASSED');
  assert.equal(result.migrationCount, 27);
});

test('V27 gate rejects synthetic reports and incorrect MariaDB versions', () => {
  const synthetic = passingReport();
  synthetic.reportSource = 'SYNTHETIC';
  assert.throws(() => evaluateV27ReleaseGate(synthetic), /not from live MariaDB/i);

  const wrongDb = passingReport();
  wrongDb.serverVersion = '10.11.8-MariaDB';
  assert.throws(() => evaluateV27ReleaseGate(wrongDb), /Expected MariaDB 11.4.13/i);
});

test('V27 gate rejects missing, reordered, duplicate, or checksum-drifted migrations', () => {
  const short = passingReport();
  short.appliedMigrations.pop();
  assert.throws(() => evaluateV27ReleaseGate(short), /exactly 27/i);

  const checksum = passingReport();
  checksum.appliedMigrations[8].checksum = 'f'.repeat(64);
  assert.throws(() => evaluateV27ReleaseGate(checksum), /exactly match/i);

  const file = passingReport();
  file.appliedMigrations[4].file = 'db/migrations/wrong.sql';
  assert.throws(() => evaluateV27ReleaseGate(file), /exactly match/i);

  const duplicate = passingReport();
  duplicate.appliedMigrations[25].version = duplicate.appliedMigrations[24].version;
  assert.throws(() => evaluateV27ReleaseGate(duplicate), /exactly match/i);

  const order = passingReport();
  [order.appliedMigrations[4], order.appliedMigrations[5]] =
    [order.appliedMigrations[5], order.appliedMigrations[4]];
  assert.throws(() => evaluateV27ReleaseGate(order), /exactly match/i);
});

test('V27 gate requires V24 archive verification and obsolete setting absence', () => {
  const archive = passingReport();
  archive.v24Archive.digestVerified = false;
  assert.throws(() => evaluateV27ReleaseGate(archive), /V24 referral archive/i);

  const setting = passingReport();
  setting.settings.WALLET_CREDIT_APPROVAL_MODE_PRESENT = true;
  assert.throws(() => evaluateV27ReleaseGate(setting), /approval-mode setting/i);
});

test('V27 gate preserves reversal controls and queued Super Admin credit approval', () => {
  const missingControl = passingReport();
  missingControl.settings.WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL = false;
  assert.throws(() => evaluateV27ReleaseGate(missingControl), /WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL/i);

  const invalidThreshold = passingReport();
  invalidThreshold.settings.WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS = true;
  assert.throws(() => evaluateV27ReleaseGate(invalidThreshold), /non-negative integer amount/i);

  const weakPolicy = passingReport();
  weakPolicy.manualCreditPolicy.superAdminOnly = false;
  assert.throws(() => evaluateV27ReleaseGate(weakPolicy), /queued Super Admin approval/i);
});

test('V27 gate rejects changes to financial record counts', () => {
  const changed = passingReport();
  changed.recordsAfter.wallet_transactions += 1;
  assert.throws(() => evaluateV27ReleaseGate(changed), /record count changed/i);
});
