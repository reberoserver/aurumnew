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
      version: ["2026.03.01_v1","2026.03.15_v2_phase1_external_clients","2026.03.22_v3_phase2_client_tasks","2026.04.01_v4_phase3_referral_programme","2026.04.10_v5_phase3_referral_completion","2026.04.20_v6_google_oauth","2026.05.01_v7_wallet_financial_control","2026.05.10_v8_wallet_withdrawal_settlement","2026.05.20_v9_fraud_status_compatibility","2026.06.01_v10_purchase_referral_commissions","2026.06.15_v11_company_funding_workflow","2026.06.20_v12_drc_localization_demo_marketplace","2026.06.25_v13_launch_demo_directory_ledger","2026.07.05_v14_security_rbac_directory_reconciliation","2026.07.15_v15_wallet_membership_checkout","2026.07.25_v16_database_driven_rbac_and_audit","2026.11.19_v17_user_language_and_bilingual_content","2026.11.20_v18_departments_and_departmental_rbac","2026.11.21_v19_department_history_and_campaign_bilingual","2026.11.22_v20_user_management_password_reset_rbac_delegation","2026.11.23_v21_usd_only_and_remove_demo","2026.11.24_v22_usd_referral_accounting_and_hardening","2026.11.24_v23_member_deposits_and_wallet_reconciliation","2026.11.24_v24_clean_usd_referral_schema","2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof","2026.11.29_v26_wallet_credit_approval_mode","2026.12.08_v27_remove_wallet_credit_approval_mode"][index],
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
