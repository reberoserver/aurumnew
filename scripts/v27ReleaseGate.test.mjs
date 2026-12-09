import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateV27ReleaseGate, V27_TARGET } from './v27ReleaseGate.mjs';

function passingReport() {
  return {
    reportSource: 'LIVE_MARIADB_EXECUTION',
    serverVersion: '11.4.13-MariaDB-ubu2404',
    targetMigration: V27_TARGET,
    appliedMigrations: Array.from({ length: 27 }, (_, i) => ({
      version: i === 26 ? V27_TARGET : `migration-${String(i + 1).padStart(3, '0')}`,
      ordinal: i + 1,
      checksum: String(i + 1).toString(16).padStart(64, '0'),
      manifestChecksum: String(i + 1).toString(16).padStart(64, '0'),
    })),
    v24Archive: { status: 'VERIFIED', digestVerified: true },
    settings: {
      WALLET_CREDIT_APPROVAL_MODE: false,
      WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL: true,
      WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS: true,
    },
    manualCreditPolicy: { queued: true, superAdminOnly: true },
    recordsBefore: {
      wallets: 3,
      wallet_transactions: 12,
      wallet_adjustment_requests: 2,
      audit_logs: 18,
      admin_audit_logs: 2,
    },
    recordsAfter: {
      wallets: 3,
      wallet_transactions: 12,
      wallet_adjustment_requests: 2,
      audit_logs: 18,
      admin_audit_logs: 2,
    },
  };
}

test('V27 gate passes a complete, internally consistent live MariaDB report', () => {
  const result = evaluateV27ReleaseGate(passingReport());
  assert.equal(result.status, 'PASSED');
  assert.equal(result.migrationCount, 27);
});

test('V27 gate rejects synthetic, missing, or wrong-version reports', () => {
  const synthetic = passingReport();
  synthetic.reportSource = 'SYNTHETIC';
  assert.throws(() => evaluateV27ReleaseGate(synthetic), /not from live MariaDB/i);

  const wrongDb = passingReport();
  wrongDb.serverVersion = '10.11.8-MariaDB';
  assert.throws(() => evaluateV27ReleaseGate(wrongDb), /Expected MariaDB 11.4.13/i);
});

test('V27 gate rejects missing migrations, duplicate ordering, and checksum mismatch', () => {
  const short = passingReport();
  short.appliedMigrations.pop();
  assert.throws(() => evaluateV27ReleaseGate(short), /exactly 27/i);

  const mismatch = passingReport();
  mismatch.appliedMigrations[8].checksum = 'f'.repeat(64);
  assert.throws(() => evaluateV27ReleaseGate(mismatch), /checksum mismatches/i);

  const duplicate = passingReport();
  duplicate.appliedMigrations[25].version = duplicate.appliedMigrations[24].version;
  assert.throws(() => evaluateV27ReleaseGate(duplicate), /checksum mismatches/i);
});

test('V27 gate requires V24 archive verification and obsolete setting removal', () => {
  const archive = passingReport();
  archive.v24Archive.digestVerified = false;
  assert.throws(() => evaluateV27ReleaseGate(archive), /V24 referral archive/i);

  const setting = passingReport();
  setting.settings.WALLET_CREDIT_APPROVAL_MODE = true;
  assert.throws(() => evaluateV27ReleaseGate(setting), /approval-mode setting/i);
});

test('V27 gate preserves reversal controls and Super Admin manual-credit approval', () => {
  const missingControl = passingReport();
  missingControl.settings.WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL = false;
  assert.throws(() => evaluateV27ReleaseGate(missingControl), /financial control setting/i);

  const weakPolicy = passingReport();
  weakPolicy.manualCreditPolicy.superAdminOnly = false;
  assert.throws(() => evaluateV27ReleaseGate(weakPolicy), /Super Admin approval/i);
});

test('V27 gate rejects changes to financial record counts', () => {
  const changed = passingReport();
  changed.recordsAfter.wallet_transactions += 1;
  assert.throws(() => evaluateV27ReleaseGate(changed), /record count changed/i);
});
