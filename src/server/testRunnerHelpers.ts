import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface CliTestResult {
  id: string;
  category: string;
  name: string;
  status: 'PASSED' | 'FAILED' | 'NOT_EXECUTED';
  passed: boolean;
  durationMs: number;
  details: string;
  error?: string;
}

export interface NodeTestTapSummary {
  file: string;
  tests: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
  subtests: CliTestResult[];
}

export const REQUIRED_WALLET_AUDIT_IDS = [
  'AUDIT-01',
  'AUDIT-02',
  'AUDIT-03',
  'AUDIT-04',
  'AUDIT-05',
  'AUDIT-06',
  'AUDIT-07',
] as const;

export function parseTapOutput(
  combinedOutput: string,
  opts: {
    file: string;
    exitStatus: number | null;
    idPrefix: string;
    category: string;
    requiredIds?: readonly string[];
  }
): NodeTestTapSummary {
  const readMetric = (name: string): number => {
    const matches = [...combinedOutput.matchAll(new RegExp(`^#\\s+${name}\\s+(\\d+)\\s*$`, 'gmi'))];
    if (matches.length === 0) return 0;
    return Number.parseInt(matches[matches.length - 1][1], 10);
  };

  const tests = readMetric('tests');
  const pass = readMetric('pass');
  const fail = readMetric('fail');
  const cancelled = readMetric('cancelled');
  const skipped = readMetric('skipped');
  const todo = readMetric('todo');

  const subtests: CliTestResult[] = [];
  const lines = combinedOutput.split(/\r?\n/);
  let idx = 0;

  for (const line of lines) {
    const m = /^(\s*)(ok|not ok)\s+\d+\s+-\s+(.+?)(?:\s+#\s+(SKIP|TODO)\b.*)?$/i.exec(line);
    if (!m) continue;
    const indent = m[1] || '';
    const ok = m[2].toLowerCase() === 'ok';
    const title = m[3].trim();
    const directive = m[4] ? m[4].toUpperCase() : null;

    if (indent === '' && opts.requiredIds && opts.requiredIds.length > 0 && !title.startsWith('AUDIT-')) {
      continue;
    }

    idx += 1;
    const auditIdMatch = /^(AUDIT-\d+)\s*:\s*(.+)$/.exec(title);
    const id = auditIdMatch ? auditIdMatch[1] : `${opts.idPrefix}-${String(idx).padStart(2, '0')}`;
    const name = auditIdMatch ? auditIdMatch[2].trim() : title;
    const passed = ok && !directive && opts.exitStatus === 0;

    subtests.push({
      id,
      category: opts.category,
      name,
      status: directive ? 'FAILED' : passed ? 'PASSED' : 'FAILED',
      passed,
      durationMs: 0,
      details: directive
        ? `Test unexpectedly marked ${directive} in ${opts.file}`
        : passed
          ? `Executed via node:test (${opts.file})`
          : `Failed in ${opts.file}`,
      ...(!passed
        ? {
            error: directive
              ? `Unexpected ${directive}`
              : `Subtest failed (exit=${opts.exitStatus ?? 'null'})`,
          }
        : {}),
    });
  }

  if (opts.requiredIds) {
    for (const reqId of opts.requiredIds) {
      if (!subtests.some((s) => s.id === reqId)) {
        subtests.push({
          id: reqId,
          category: opts.category,
          name: `Required audit test ${reqId}`,
          status: 'FAILED',
          passed: false,
          durationMs: 0,
          details: `Required test ${reqId} missing from TAP output of ${opts.file}`,
          error: `Missing required test ${reqId}`,
        });
      }
    }
  }

  if (opts.exitStatus !== 0 || tests === 0 || fail > 0 || cancelled > 0 || skipped > 0 || todo > 0 || pass !== tests) {
    if (subtests.length === 0 || subtests.every((s) => s.passed)) {
      subtests.push({
        id: `${opts.idPrefix}-RUNNER`,
        category: opts.category,
        name: `${opts.file} runner integrity`,
        status: 'FAILED',
        passed: false,
        durationMs: 0,
        details: `exit=${opts.exitStatus}, tests=${tests}, pass=${pass}, fail=${fail}, skipped=${skipped}, cancelled=${cancelled}, todo=${todo}`,
        error: `Node test suite ${opts.file} failed or had skipped/cancelled/todo tests`,
      });
    }
  }

  return { file: opts.file, tests, pass, fail, cancelled, skipped, todo, subtests };
}

export function runNodeTestSuiteWithTap(
  relativeTestFile: string,
  opts: {
    idPrefix: string;
    category: string;
    requiredIds?: readonly string[];
  }
): NodeTestTapSummary {
  const tsxCliPath = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const testFilePath = path.resolve(process.cwd(), relativeTestFile);

  const proc = spawnSync(process.execPath, [tsxCliPath, '--test', '--test-reporter=tap', testFilePath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      AURUM_ENV: 'test',
      NODE_ENV: 'test',
      DATABASE_DRIVER: 'sqlite',
    },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });

  const combinedOutput = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  return parseTapOutput(combinedOutput, {
    file: relativeTestFile,
    exitStatus: proc.status,
    idPrefix: opts.idPrefix,
    category: opts.category,
    requiredIds: opts.requiredIds,
  });
}

function summarizeTapGroup(summary: NodeTestTapSummary) {
  const passedCount = summary.subtests.filter((s) => s.status === 'PASSED').length;
  const failedSubtests = summary.subtests.filter((s) => s.status === 'FAILED').length;
  return {
    total: summary.subtests.length,
    passed: passedCount,
    failed: Math.max(summary.fail, failedSubtests),
    skipped: summary.skipped + summary.cancelled + summary.todo,
  };
}

export function buildCombinedTestReport(params: {
  baseReport: {
    total: number;
    passed: number;
    failed: number;
    notExecuted: number;
    timestamp: string;
    isolationVerified: boolean;
    translationCompleteness?: unknown;
    results: CliTestResult[];
  };
  runtimeCfgSummary: NodeTestTapSummary;
  walletAuditSummary: NodeTestTapSummary;
  releaseGateSummary: NodeTestTapSummary;
}) {
  const extraResults = [
    ...params.runtimeCfgSummary.subtests,
    ...params.walletAuditSummary.subtests,
    ...params.releaseGateSummary.subtests,
  ];
  const extraPassed = extraResults.filter((r) => r.status === 'PASSED').length;
  const extraNotExecuted = extraResults.filter((r) => r.status === 'NOT_EXECUTED').length;
  const extraFailed = extraResults.filter((r) => r.status === 'FAILED').length;

  const combinedResults = [...params.baseReport.results, ...extraResults];
  const combinedTotal = params.baseReport.total + extraResults.length;
  const combinedPassed = params.baseReport.passed + extraPassed;
  const combinedFailed = params.baseReport.failed + extraFailed;
  const combinedNotExecuted = Number(params.baseReport.notExecuted || 0) + extraNotExecuted;

  return {
    total: combinedTotal,
    passed: combinedPassed,
    failed: combinedFailed,
    notExecuted: combinedNotExecuted,
    timestamp: params.baseReport.timestamp,
    isolationVerified: params.baseReport.isolationVerified,
    translationCompleteness: params.baseReport.translationCompleteness,
    walletAuditSummary: summarizeTapGroup(params.walletAuditSummary),
    runtimeConfigSummary: summarizeTapGroup(params.runtimeCfgSummary),
    releaseGateSummary: summarizeTapGroup(params.releaseGateSummary),
    results: combinedResults.map((r) => ({
      id: r.id,
      category: r.category,
      name: r.name,
      status: r.status,
      passed: r.passed,
      durationMs: r.durationMs,
      details: r.details,
      ...(r.error ? { error: r.error } : {}),
    })),
  };
}
