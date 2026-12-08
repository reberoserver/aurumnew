import { initSqliteDevDatabase, db } from './db.ts';
import { initializeRuntimeConfig } from './runtimeConfig.ts';
import { runAutomatedTestSuite } from './tests.ts';
import {
  buildCombinedTestReport,
  REQUIRED_WALLET_AUDIT_IDS,
  runNodeTestSuiteWithTap,
} from './testRunnerHelpers.ts';

async function main() {
  const rawAurum = String(process.env.AURUM_ENV ?? '').trim().toLowerCase();
  const rawNode = String(process.env.NODE_ENV ?? '').trim().toLowerCase();
  if (rawAurum === 'production' || rawAurum === 'staging' || rawNode === 'production') {
    throw new Error(
      `[AURUM-TEST-CLI] Refused to launch isolated SQLite test suite under protected environment (AURUM_ENV=${rawAurum || 'unset'}, NODE_ENV=${rawNode || 'unset'}).`
    );
  }

  if (!rawAurum) {
    process.env.AURUM_ENV = 'test';
  }
  if (!rawNode || (rawNode === 'development' && process.env.AURUM_ENV === 'test')) {
    process.env.NODE_ENV = 'test';
  }
  if (!String(process.env.DATABASE_DRIVER ?? '').trim()) {
    process.env.DATABASE_DRIVER = 'sqlite';
  }

  initializeRuntimeConfig(process.env);
  await initSqliteDevDatabase();
  let report;
  try {
    report = await runAutomatedTestSuite();
  } finally {
    await db.close().catch(() => {});
  }

  const runtimeCfgSummary = runNodeTestSuiteWithTap('src/server/runtimeConfig.test.ts', {
    idPrefix: 'RTCFG',
    category: 'RUNTIME_CONFIG_SECURITY',
  });
  const walletAuditSummary = runNodeTestSuiteWithTap('src/server/walletSecurityAudit.test.ts', {
    idPrefix: 'AUDIT',
    category: 'WALLET_SECURITY_AUDIT',
    requiredIds: REQUIRED_WALLET_AUDIT_IDS,
  });
  const releaseGateSummary = runNodeTestSuiteWithTap('src/server/releaseGate.test.ts', {
    idPrefix: 'RELGATE',
    category: 'RELEASE_PIPELINE_VERIFICATION',
  });

  const combinedReport = buildCombinedTestReport({
    baseReport: report,
    runtimeCfgSummary,
    walletAuditSummary,
    releaseGateSummary,
  });

  console.log(JSON.stringify(combinedReport, null, 2));
  if (combinedReport.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[AURUM-TEST-CLI] Fatal error:', err);
  process.exit(1);
});
