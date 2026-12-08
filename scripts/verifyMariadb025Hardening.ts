/**
 * AURUM v1.3.6 — Unified MariaDB 11.4.13 Migration 025 & Hardening Verifier CLI
 *
 * Delegates verification and fail-closed safety policy to:
 *   - src/server/mariadbTestPolicy.ts
 *   - src/server/mariadb025Verifier.ts
 *
 * Explicit Verification Modes (never silently switched):
 *   Mode A — LOCAL_DISPOSABLE (local/CI MariaDB with CREATE/DROP DATABASE privilege):
 *     AURUM_MARIADB_TEST_HOST=127.0.0.1 AURUM_MARIADB_TEST_PORT=3306 \
 *     AURUM_MARIADB_TEST_USER=aurum_test_runner AURUM_MARIADB_TEST_PASSWORD=... \
 *     npx tsx scripts/verifyMariadb025Hardening.ts --mode=local-disposable --confirm-disposable
 *
 *   Mode B — PREPROVISIONED_CPANEL (cPanel shared hosting without CREATE/DROP DATABASE privilege):
 *     AURUM_MARIADB_TEST_HOST=127.0.0.1 AURUM_MARIADB_TEST_PORT=3306 \
 *     AURUM_MARIADB_TEST_USER=newsycpt_test AURUM_MARIADB_TEST_PASSWORD=... \
 *     AURUM_MARIADB_TEST_MODE=preprovisioned \
 *     AURUM_MARIADB_TEST_DB_FRESH=newsycpt_test_fresh \
 *     AURUM_MARIADB_TEST_DB_UPGRADE=newsycpt_test_upgrade \
 *     AURUM_MARIADB_TEST_DB_INTERRUPT=newsycpt_test_interrupt \
 *     npx tsx scripts/verifyMariadb025Hardening.ts --mode=preprovisioned --confirm-preprovisioned-test-dbs
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  MariaDbDisposableConfigError,
  isExactMariaDb11413Version,
  validateDisposableMariaDbConfig,
  resolveMariaDbVerificationConfig,
  validateMariaDbTestUsername,
  validatePreProvisionedTestDbName,
  inspectDatabaseObjects,
  assertModeBDatabaseIsolation,
  assertPreProvisionedDatabaseEmpty,
  cleanupPreProvisionedDatabaseObjects,
  createModeBOwnershipTracker,
  parseMariaDbSchemaPattern,
  unescapeMariaDbSchemaPattern,
  ModeBOwnershipTracker,
  FORBIDDEN_DB_NAMES,
  type DatabaseObjectInventory,
  type MariaDbVerificationMode,
  type MariaDbVerifierStatus,
  type ModeBCleanupResult,
  type ModeBIsolationReport,
  type ModeBObjectOwnershipInventory,
  type ParsedMariaDbSchemaPattern,
  type ResolvedMariaDbVerificationConfig,
  type SqlQueryable,
} from '../src/server/mariadbTestPolicy.ts';
import { verifyMariadb025Hardening } from '../src/server/mariadb025Verifier.ts';

export {
  MariaDbDisposableConfigError,
  isExactMariaDb11413Version,
  validateDisposableMariaDbConfig,
  resolveMariaDbVerificationConfig,
  validateMariaDbTestUsername,
  validatePreProvisionedTestDbName,
  inspectDatabaseObjects,
  assertModeBDatabaseIsolation,
  assertPreProvisionedDatabaseEmpty,
  cleanupPreProvisionedDatabaseObjects,
  createModeBOwnershipTracker,
  parseMariaDbSchemaPattern,
  unescapeMariaDbSchemaPattern,
  ModeBOwnershipTracker,
  FORBIDDEN_DB_NAMES,
  verifyMariadb025Hardening,
  type DatabaseObjectInventory,
  type MariaDbVerificationMode,
  type MariaDbVerifierStatus,
  type ModeBCleanupResult,
  type ModeBIsolationReport,
  type ModeBObjectOwnershipInventory,
  type ParsedMariaDbSchemaPattern,
  type ResolvedMariaDbVerificationConfig,
  type SqlQueryable,
};

async function main() {
  try {
    const report = await verifyMariadb025Hardening(process.argv.slice(2), process.env);
    if (report.overallStatus === 'PASSED' && report.cleanupVerified !== true) {
      report.overallStatus = 'FAILED';
      report.status = 'FAILED';
    }
    console.log(JSON.stringify(report, null, 2));
    if (report.overallStatus === 'BLOCKED' || report.overallStatus === 'NOT_EXECUTED') {
      process.exitCode = 2;
    } else if (report.overallStatus !== 'PASSED') {
      process.exitCode = 1;
    }
  } catch (err: any) {
    if (err instanceof MariaDbDisposableConfigError) {
      console.error(err.message);
      console.log(
        JSON.stringify(
          {
            overallStatus: err.verifierStatus,
            status: err.verifierStatus,
            synthetic: false,
            reportSource: 'LIVE_MARIADB_CONFIG_GUARD',
            exitCode: err.exitCode,
            findings: [err.message],
          },
          null,
          2
        )
      );
      process.exit(err.exitCode);
    }
    console.error('[MARIADB-025-VERIFY-FATAL]', err?.message || err);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
