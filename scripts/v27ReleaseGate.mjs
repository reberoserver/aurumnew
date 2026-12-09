/**
 * AURUM V27 release evidence validator.
 * Pure validation only: never connects to a database or runs migrations.
 * Evidence must be produced by a separate live MariaDB 11.4.13 verifier.
 */
export const V27_TARGET = '2026.12.08_v27_remove_wallet_credit_approval_mode';
export const EXPECTED_V27_MANIFEST = [
  {
    "file": "db/mysql_migration.sql",
    "sha256": "2ccfb5532c5cc9b202f17d2058282fa3ae117b62f12362c9e512b639667a3bd2"
  },
  {
    "file": "db/migrations/002_phase1_external_clients_funding.sql",
    "sha256": "72e3f15d0b372c5fc714569ea3c02df8f0a2189c602a692371f0e5569e2ba21d"
  },
  {
    "file": "db/migrations/003_phase2_client_tasks_approval.sql",
    "sha256": "ce1a1e3301a2e85823abd294e88ad080ee3ccf40bbed03f3ca8ee5c549d64fa6"
  },
  {
    "file": "db/migrations/004_phase3_referral_programme.sql",
    "sha256": "3aff1940c3cf3b984bbe2589a6d7800fdc622d3f6b514cea647f24cd55442c89"
  },
  {
    "file": "db/migrations/005_phase3_referral_completion.sql",
    "sha256": "642e159033724db502da93dbaf30ee96564235c27951802dafa5a470b10905c8"
  },
  {
    "file": "db/migrations/006_phase3_google_oauth.sql",
    "sha256": "10125d21dbd8a1e79d5e796ceedf909bea12225297488df4b54bb2bac7df4323"
  },
  {
    "file": "db/migrations/007_wallet_financial_control.sql",
    "sha256": "1c4cd71f865773a4089056ac89c2d70928255ed6e651846e57904315c1ab019b"
  },
  {
    "file": "db/migrations/008_wallet_withdrawal_settlement_control.sql",
    "sha256": "01bd04cbb800bcce82a14f31347051954a2e535396c0fac647e97fe46e64642b"
  },
  {
    "file": "db/migrations/009_fraud_status_compatibility.sql",
    "sha256": "3d369e19b60f4b651a78002385ca51e6c1b2e5b8fef232bf7496fa3de299af0f"
  },
  {
    "file": "db/migrations/010_purchase_referral_commissions.sql",
    "sha256": "437dc08ba8c2e9dc8a367f96926b058f41ad35e829c92ada15799f80e89b478e"
  },
  {
    "file": "db/migrations/011_company_funding_workflow.sql",
    "sha256": "13e3f243518db7a6e34f1ab1d3c824ff85269939e33e74bafcc562504ffe7838"
  },
  {
    "file": "db/migrations/012_drc_localization_demo_marketplace.sql",
    "sha256": "641d1bed9a4b75e18cfc630175093a74c99c1f54e791b8b7dbbdbf27bd823353"
  },
  {
    "file": "db/migrations/013_drc_launch_demo_directory_ledger.sql",
    "sha256": "21c38ed7a2440eed909bf0f2506af12388b31e714354f8803dfd4b1bf1f70d5f"
  },
  {
    "file": "db/migrations/014_v122_security_rbac_directory_reconciliation.sql",
    "sha256": "c5f63bd4c0f74b3c21f2f8ae6fedd50ee8794a846815edd05e19cb528be42e41"
  },
  {
    "file": "db/migrations/015_wallet_membership_checkout.sql",
    "sha256": "c40b209ea79d438109a4901ca4779ba669ad66e7f0bdb1fe594076ff1dc843cd"
  },
  {
    "file": "db/migrations/016_database_driven_rbac_and_audit.sql",
    "sha256": "d140d27ca65ff796e1c07ab2f5e6ea6b655a366f3c3c21cdc8fdf26b79437036"
  },
  {
    "file": "db/migrations/017_user_language_and_bilingual_content.sql",
    "sha256": "cad914ba3f510f5e7c98f1b58f7db23091df0e707f98faf08b5055b89d46d2d6"
  },
  {
    "file": "db/migrations/018_departments_and_departmental_rbac.sql",
    "sha256": "c85106c5923c9be7e9ae8d35e4e27751dfa1e7e1eb8e45ed2476c65505258b5a"
  },
  {
    "file": "db/migrations/019_department_history_and_campaign_bilingual.sql",
    "sha256": "4255e360618a34700707b4ca678ceb9733d7bf16dce251020e3e330db108016d"
  },
  {
    "file": "db/migrations/020_user_management_password_reset_rbac_delegation.sql",
    "sha256": "47dc287e20db0f964c888ab79352e671a07b9dee3e28e89b14983b6021c6ea9b"
  },
  {
    "file": "db/migrations/021_usd_only_and_remove_demo.sql",
    "sha256": "f4650676dd40038cbf9c29aaceba59d4f4bab9e28a2c5af5191ba7633056a99a"
  },
  {
    "file": "db/migrations/022_usd_referral_accounting_and_hardening.sql",
    "sha256": "ffa5497ea54f7e0a9fb62b258a5036fc6ea487ebd11652427201e8a10c11e380"
  },
  {
    "file": "db/migrations/023_member_deposits_and_wallet_reconciliation.sql",
    "sha256": "6039eb4393af5e380d6c85a0c9f67f411039f8004c8d7fccbf807ef26932558e"
  },
  {
    "file": "db/migrations/024_clean_usd_referral_schema.sql",
    "sha256": "9ade1c14811ef76aff728fcd0425d00e332c4b75385e4a6525ff21843119a859"
  },
  {
    "file": "db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql",
    "sha256": "1d994ff873bae95cc6ff141553320a134b9861fa70837e79c673ded8a1ba0d34"
  },
  {
    "file": "db/migrations/026_wallet_credit_approval_mode.sql",
    "sha256": "7177cea786f05b51a2a36ac7da4d040b2ec34f346c2fb776528e4aebea18962b"
  },
  {
    "file": "db/migrations/027_remove_wallet_credit_approval_mode.sql",
    "sha256": "b7f8435adc169baa87018ff4e7ed7c5a10c854c5c6f46482358e7dc07cf58553"
  }
];

const REQUIRED_RECORD_GROUPS = [
  'wallets', 'wallet_transactions', 'wallet_adjustment_requests',
  'audit_logs', 'admin_audit_logs',
];

function fail(message) {
  throw new Error(`[AURUM-V27-RELEASE-GATE] ${message}`);
}
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function isTrue(value) {
  return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
}
function validThreshold(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0;
  return typeof value === 'string' && /^\\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value));
}

export function evaluateV27ReleaseGate(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) fail('Missing structured verification report.');
  if (report.reportSource !== 'LIVE_MARIADB_EXECUTION') fail('Report is not from live MariaDB execution.');
  if (!/^11\\.4\\.13(?:[-+].*)?$/.test(String(report.serverVersion || ''))) {
    fail(`Expected MariaDB 11.4.13; received ${report.serverVersion || 'unknown'}.`);
  }
  if (report.targetMigration !== V27_TARGET) fail(`Expected latest migration ${V27_TARGET}.`);

  const migrations = report.appliedMigrations;
  if (!Array.isArray(migrations) || migrations.length !== EXPECTED_V27_MANIFEST.length) {
    fail(`Expected exactly ${EXPECTED_V27_MANIFEST.length} applied migrations.`);
  }
  const versions = migrations.map(item => item?.version);
  const verified = migrations.every((item, index) => {
    const expected = EXPECTED_V27_MANIFEST[index];
    return item &&
      item.ordinal === index + 1 &&
      typeof item.version === 'string' && item.version.length > 0 &&
      item.file === expected.file &&
      String(item.checksum || '').toLowerCase() === expected.sha256 &&
      String(item.manifestChecksum || '').toLowerCase() === expected.sha256;
  });
  if (new Set(versions).size !== EXPECTED_V27_MANIFEST.length || !verified) {
    fail('Applied migration sequence does not exactly match the committed 27-file SHA-256 manifest.');
  }
  if (versions[versions.length - 1] !== V27_TARGET) fail('V27 is not the final migration.');

  if (report.v24Archive?.status !== 'VERIFIED' || report.v24Archive?.digestVerified !== true) {
    fail('V24 referral archive integrity was not verified.');
  }
  const settings = report.settings;
  if (!settings || settings.WALLET_CREDIT_APPROVAL_MODE_PRESENT !== false) {
    fail('Obsolete WALLET_CREDIT_APPROVAL_MODE setting is still present or was not checked.');
  }
  if (!isTrue(settings.WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL)) {
    fail('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL was not preserved as enabled.');
  }
  if (!validThreshold(settings.WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS)) {
    fail('WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS is missing or is not a valid non-negative integer amount in cents.');
  }
  if (!isTrue(report.manualCreditPolicy?.queued) || !isTrue(report.manualCreditPolicy?.superAdminOnly)) {
    fail('Manual credits are not proven to require queued Super Admin approval.');
  }

  const before = report.recordsBefore, after = report.recordsAfter;
  if (!before || !after) fail('Before/after financial record inventories are required.');
  for (const group of REQUIRED_RECORD_GROUPS) {
    if (!isCount(before[group]) || !isCount(after[group])) fail(`Missing valid before/after record counts for ${group}.`);
    if (before[group] !== after[group]) fail(`Financial record count changed during V27 verification: ${group}.`);
  }

  return {
    status: 'PASSED',
    targetMigration: V27_TARGET,
    migrationCount: EXPECTED_V27_MANIFEST.length,
    serverVersion: report.serverVersion,
    checks: [
      'MariaDB 11.4.13',
      'Exact 27-file migration order and SHA-256 manifest',
      'V24 archive digest',
      'obsolete approval-mode setting absent',
      'reversal dual approval and numeric threshold preserved',
      'manual credits require queued Super Admin approval',
      'financial record counts preserved',
    ],
  };
}
