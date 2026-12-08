import express, { Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { db, initSqliteDevDatabase } from './src/server/db.ts';
import {
  evaluateStartupMigrationPolicy,
  MigrationExecutionError,
  mysqlDb,
} from './src/server/dbMysql.ts';
import { seedInitialData } from './src/server/seed.ts';
import { apiRouter } from './src/server/routes.ts';
import { APP_VERSION, APP_RELEASE_DATE, LATEST_MIGRATION_VERSION } from './src/version.ts';
import {
  initializeRuntimeConfig,
  resolveAllowedHosts,
  type ValidatedRuntimeConfig,
} from './src/server/runtimeConfig.ts';
import { runLiveMysqlReadOnlyStagingInspection } from './src/server/stagingInspector.ts';

function resolveAppPath(...segments: string[]): string {
  const candidates = [
    path.resolve(process.cwd(), ...segments),
    ...(typeof __dirname !== 'undefined'
      ? [
          path.resolve(__dirname, '..', ...segments),
          path.resolve(__dirname, ...segments),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

const envPath = resolveAppPath('.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

type MigrationCliAction =
  | 'status'
  | 'dry-run'
  | 'apply'
  | 'inspect-staging'
  | 'recover-v24-plan'
  | 'recover-v24-apply'
  | 'recover-v24-fresh-install';

function resolveMigrationCliAction(): MigrationCliAction | null {
  const args = new Set(process.argv.slice(2));
  if (args.has('--inspect-staging')) return 'inspect-staging';
  if (args.has('--recover-v24-fresh-install')) return 'recover-v24-fresh-install';
  if (args.has('--recover-v24-apply')) return 'recover-v24-apply';
  if (args.has('--recover-v24-plan')) return 'recover-v24-plan';
  if (args.has('--migrate-status')) return 'status';
  if (args.has('--migrate-dry-run')) return 'dry-run';
  if (args.has('--migrate')) return 'apply';

  const envAction = (process.env.AURUM_MIGRATE_ACTION || '').trim().toLowerCase();
  if (
    envAction === 'status' ||
    envAction === 'dry-run' ||
    envAction === 'apply' ||
    envAction === 'inspect-staging' ||
    envAction === 'recover-v24-plan' ||
    envAction === 'recover-v24-apply' ||
    envAction === 'recover-v24-fresh-install'
  ) {
    return envAction;
  }
  return null;
}

function readCliOption(name: string): string {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    if (a === name && i + 1 < argv.length) return argv[i + 1];
  }
  return '';
}

async function runControlledMigrationCli(
  action: MigrationCliAction,
  runtimeConfig: ValidatedRuntimeConfig
): Promise<void> {
  if (action === 'inspect-staging') {
    try {
      const report = await runLiveMysqlReadOnlyStagingInspection(process.env, process.cwd());
      console.log(JSON.stringify(report, null, 2));
      return;
    } catch (err: any) {
      console.error(
        JSON.stringify(
          {
            success: false,
            mode: 'inspect-staging',
            error: err?.message || String(err),
          },
          null,
          2
        )
      );
      process.exit(1);
    }
  }

  if (runtimeConfig.databaseDriver !== 'mysql') {
    console.error(
      JSON.stringify(
        {
          success: false,
          mode: action,
          error: `Controlled SQL migrations apply to MySQL/MariaDB only (resolved DATABASE_DRIVER='${runtimeConfig.databaseDriver}').`,
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  let connected = false;
  try {
    connected = await mysqlDb.connect();
    if (!connected) {
      console.error(
        JSON.stringify(
          {
            success: false,
            mode: action,
            error: 'Unable to connect to MySQL/MariaDB. Verify MYSQL_HOST, MYSQL_PORT, MYSQL_DATABASE, MYSQL_USER, and MYSQL_PASSWORD in .env.',
          },
          null,
          2
        )
      );
      process.exit(1);
    }

    if (action === 'status') {
      const verification = await mysqlDb.verifyMigrationState();
      console.log(
        JSON.stringify(
          {
            success: verification.canSafelyMigrate,
            mode: 'status',
            ...verification,
          },
          null,
          2
        )
      );
      if (!verification.canSafelyMigrate) {
        process.exit(2);
      }
      return;
    }

    if (action === 'recover-v24-plan') {
      const backupDbName =
        readCliOption('--backup-db') ||
        String(process.env.AURUM_V24_BACKUP_DB || process.env.MYSQL_BACKUP_DATABASE || '').trim();
      const plan = await mysqlDb.planV24RecoveryFromBackupDb({
        backupDatabaseName: backupDbName,
      });
      console.log(JSON.stringify(plan, null, 2));
      if (!plan.canApply) {
        process.exit(2);
      }
      return;
    }

    if (action === 'recover-v24-apply') {
      const backupDbName =
        readCliOption('--backup-db') ||
        String(process.env.AURUM_V24_BACKUP_DB || process.env.MYSQL_BACKUP_DATABASE || '').trim();
      const expectedPlanDigest =
        readCliOption('--plan-digest') || String(process.env.AURUM_V24_PLAN_DIGEST || '').trim();
      const approvedByOperator =
        process.argv.includes('--confirm-v24-backup-recovery') ||
        process.env.AURUM_V24_CONFIRM_RECOVERY === 'true';
      const result = await mysqlDb.applyV24RecoveryFromBackupDb({
        backupDatabaseName: backupDbName,
        approvedByOperator,
        expectedPlanDigest,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (action === 'recover-v24-fresh-install') {
      const confirmed =
        process.argv.includes('--confirm-v24-fresh-install') ||
        process.env.AURUM_V24_CONFIRM_FRESH_INSTALL === 'true';
      const allowPartialResume =
        process.argv.includes('--resume-partial') ||
        process.env.AURUM_MIGRATE_RESUME_PARTIAL === 'true';
      if (!confirmed) {
        const plan = await mysqlDb.planV24FreshInstallRecovery();
        console.log(JSON.stringify(plan, null, 2));
        if (!plan.canApply) {
          process.exit(2);
        }
        return;
      }
      const result = await mysqlDb.applyV24FreshInstallRecovery({
        approvedByOperator: true,
        allowPartialResume,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const dryRun = action === 'dry-run';
    const allowPartialResume =
      process.argv.includes('--resume-partial') || process.env.AURUM_MIGRATE_RESUME_PARTIAL === 'true';
    const result = await mysqlDb.runSchemaMigration({ dryRun, allowPartialResume });
    console.log(
      JSON.stringify(
        {
          mode: action,
          ...result,
        },
        null,
        2
      )
    );
  } catch (err: any) {
    if (err instanceof MigrationExecutionError) {
      console.error(
        JSON.stringify(
          {
            success: false,
            mode: action,
            failure: err.details,
          },
          null,
          2
        )
      );
    } else {
      console.error(
        JSON.stringify(
          {
            success: false,
            mode: action,
            error: err?.message || String(err),
          },
          null,
          2
        )
      );
    }
    process.exit(1);
  } finally {
    if (connected) {
      await mysqlDb.close();
    }
  }
}

async function startServer() {
  // Authoritative fail-closed environment & database protection validation MUST succeed
  // before any migration CLI, database connection, seeding, background worker, or HTTP listener starts.
  const runtimeConfig = initializeRuntimeConfig(process.env);

  const migrationCliAction = resolveMigrationCliAction();
  if (migrationCliAction) {
    await runControlledMigrationCli(migrationCliAction, runtimeConfig);
    return;
  }

  const isProdLike = runtimeConfig.isProductionLike;
  const driver = runtimeConfig.databaseDriver;

  console.log(
    `[AURUM] Starting Platform Server (Environment: ${runtimeConfig.aurumEnv.toUpperCase()}, NODE_ENV: ${runtimeConfig.nodeEnv.toUpperCase()})...`
  );
  console.log(`[AURUM] Configured Database Driver: ${driver.toUpperCase()}`);

  if (driver === 'mysql') {
    const preConnectPolicy = evaluateStartupMigrationPolicy({ env: process.env });
    if (!preConnectPolicy.allowed) {
      console.error(preConnectPolicy.reason);
      process.exit(1);
    }

    console.log('[AURUM] Initializing MySQL/MariaDB Database Connection...');
    const connected = await mysqlDb.connect();

    if (!connected) {
      console.error('[AURUM-FATAL] REFUSED TO START: MySQL/MariaDB database is required and cannot be reached.');
      console.error('[AURUM-FATAL] Silent fallback to SQLite is strictly prohibited.');
      process.exit(1);
    }

    console.log('[AURUM] Verifying MySQL/MariaDB Schema State (Read-Only Startup Guard — Auto-Migration Disabled)...');
    const verification = await mysqlDb.verifyMigrationState();
    const policy = evaluateStartupMigrationPolicy({ env: process.env, verification });
    if (!policy.allowed) {
      console.error(policy.reason);
      await mysqlDb.close();
      process.exit(1);
    }
    console.log(
      `[AURUM] Schema Verification Passed: ${verification.appliedCount}/${verification.totalMigrations} migrations verified (Version: ${verification.latestTargetVersion})`
    );
  } else {
    if (!runtimeConfig.sqlitePermitted) {
      throw new Error(
        `[AURUM-FATAL] SQLite driver is strictly prohibited in ${runtimeConfig.aurumEnv} mode.`
      );
    }
    console.log(`[AURUM] Initializing Embedded SQLite Database (${runtimeConfig.aurumEnv.toUpperCase()})...`);
    await initSqliteDevDatabase();
  }

  // Seed baseline administrative roles and operational configurations
  console.log('[AURUM] Verifying Baseline Data & Security Policies (Argon2id)...');
  await seedInitialData();

  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  if (isProdLike) {
    app.set('trust proxy', 1);
  }

  // Block accidental exposure of secrets, database files, logs, backups, or private uploads
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqPath = req.path.toLowerCase();
    const hasBlockedPrefix =
      reqPath.startsWith('/.env') ||
      reqPath.includes('/.env') ||
      reqPath.startsWith('/.git') ||
      reqPath.startsWith('/db') ||
      reqPath.startsWith('/data') ||
      reqPath.startsWith('/logs') ||
      reqPath.startsWith('/log/') ||
      reqPath.startsWith('/backup') ||
      reqPath.startsWith('/uploads') ||
      reqPath.startsWith('/private');

    const hasBlockedExtension =
      reqPath.endsWith('.env') ||
      reqPath.endsWith('.sql') ||
      reqPath.endsWith('.db') ||
      reqPath.endsWith('.sqlite') ||
      reqPath.endsWith('.sqlite3') ||
      reqPath.endsWith('.log') ||
      reqPath.endsWith('.bak') ||
      reqPath.endsWith('.old') ||
      reqPath.endsWith('.orig') ||
      reqPath.endsWith('.swp') ||
      reqPath.endsWith('.tar') ||
      reqPath.endsWith('.tar.gz') ||
      reqPath.endsWith('.tgz') ||
      reqPath.endsWith('.gz');

    if (hasBlockedPrefix || hasBlockedExtension) {
      return res.status(404).send('Not Found');
    }

    if (
      isProdLike &&
      (reqPath.startsWith('/.') ||
        reqPath.startsWith('/src') ||
        reqPath.startsWith('/dist-server') ||
        reqPath.startsWith('/node_modules') ||
        reqPath.startsWith('/releases') ||
        reqPath === '/package.json' ||
        reqPath === '/package-lock.json' ||
        reqPath === '/tsconfig.json' ||
        reqPath === '/app.js' ||
        reqPath === '/migrate.js' ||
        reqPath === '/server.ts' ||
        reqPath === '/deployment_cpanel.md' ||
        reqPath === '/release_manifest.md' ||
        reqPath === '/changelog.md' ||
        reqPath === '/release-metadata.json' ||
        reqPath.endsWith('.zip'))
    ) {
      return res.status(404).send('Not Found');
    }

    next();
  });

  // Mount Unified API Router
  app.use('/api', apiRouter);

  const loadReleaseMetadata = () => {
    const metaPath = resolveAppPath('release-metadata.json');
    let parsed: any = null;
    if (fs.existsSync(metaPath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {
        parsed = null;
      }
    }
    const activeVersion = parsed?.version || APP_VERSION;
    const releasesDir = resolveAppPath('releases');
    const archivedVersions: string[] = [];
    if (fs.existsSync(releasesDir)) {
      for (const entry of fs.readdirSync(releasesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name)) {
          archivedVersions.push(entry.name.slice(1));
        }
      }
      archivedVersions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    }
    return {
      version: activeVersion,
      previousVersion: parsed?.previousVersion || null,
      releaseDate: parsed?.releaseDate || APP_RELEASE_DATE,
      latestMigration: parsed?.latestMigration || LATEST_MIGRATION_VERSION,
      testSummary: parsed?.testSummary || null,
      buildStatus: parsed?.buildStatus || null,
      packages: parsed?.packages || {
        cpanel: { fileName: `aurum-cpanel-release-v${activeVersion}.zip` },
        development: { fileName: `aurum-development-complete-v${activeVersion}.zip` },
        migrations: { fileName: `aurum-db-migrations-v${activeVersion}.zip` },
      },
      archivedVersions,
    };
  };

  const resolveReleaseZipDownload = (requestedName: string): { zipPath: string; downloadName: string } | null => {
    const match = /^aurum-(cpanel-release|development-complete|db-migrations(?:-006-009)?)(?:-v(\d+\.\d+\.\d+))?\.zip$/.exec(
      requestedName
    );
    if (!match) return null;

    const kind = match[1] === 'db-migrations-006-009' ? 'db-migrations' : match[1];
    const meta = loadReleaseMetadata();
    const targetVersion = match[2] || meta.version;
    const versionedFileName = `aurum-${kind}-v${targetVersion}.zip`;
    const archivePath = resolveAppPath('releases', `v${targetVersion}`, versionedFileName);
    if (fs.existsSync(archivePath)) {
      return { zipPath: archivePath, downloadName: versionedFileName };
    }

    const legacyRootPath = resolveAppPath(requestedName);
    if (fs.existsSync(legacyRootPath)) {
      return { zipPath: legacyRootPath, downloadName: requestedName };
    }
    return null;
  };

  if (!isProdLike) {
    // Development-only release metadata & archive download helpers (disabled in staging/production)
    app.get('/api/dev/release-info', (_req: Request, res: Response) => {
      return res.json(loadReleaseMetadata());
    });

    app.get('/api/dev/download/:fileName', (req: Request, res: Response) => {
      const resolved = resolveReleaseZipDownload(String(req.params.fileName || ''));
      if (!resolved) {
        return res.status(404).json({ error: 'Release archive not found' });
      }
      return res.download(resolved.zipPath, resolved.downloadName);
    });
  }

  // Explicit JSON 404 for unknown /api/* routes so they never fall through to SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  if (!isProdLike) {
    // Development-only direct release archive download helper (blocked in production)
    app.get('/download/:fileName', (req: Request, res: Response) => {
      const resolved = resolveReleaseZipDownload(String(req.params.fileName || ''));
      if (!resolved) {
        return res.status(404).json({ error: 'Release archive not found' });
      }
      return res.download(resolved.zipPath, resolved.downloadName);
    });

    // Development mode with Vite middlewares (dynamically loaded only outside production)
    const vitePkg = 'vite';
    const { createServer: createViteServer } = await import(/* @vite-ignore */ vitePkg);
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        host: '0.0.0.0',
        port: PORT,
        allowedHosts: resolveAllowedHosts(process.env),
        hmr: process.env.DISABLE_HMR !== 'true',
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });

    app.use(vite.middlewares);
  } else {
    // Production static serving from compiled dist/
    const distPath = resolveAppPath('dist');
    const indexHtmlPath = path.resolve(distPath, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(`[AURUM-FATAL] Compiled frontend build missing at ${indexHtmlPath}. Run "npm run build" before starting production.`);
    }

    app.use(
      express.static(distPath, {
        dotfiles: 'ignore',
        index: 'index.html',
        maxAge: '1h',
      })
    );

    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(indexHtmlPath);
    });
  }

  // Global error handler
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[AURUM-HTTP-ERR]', err?.message || err);
    if (res.headersSent) return;
    res.status(err?.status || 500).json({ error: isProdLike ? 'Internal server error' : (err?.message || 'Internal server error') });
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[AURUM] Platform server running on http://0.0.0.0:${PORT}`);
    console.log(`[AURUM] Active Database Engine: ${db.engine.toUpperCase()}`);
    console.log(`[AURUM] Payout Day: Friday | Operational Currency: USD ($) | Legacy CDF/RWF Segregated`);
  });

  // Graceful shutdown handling
  const shutdown = async (signal: string) => {
    console.log(`[AURUM] Received ${signal}. Gracefully closing connections...`);
    server.close(async () => {
      try {
        if (mysqlDb.getIsConnected()) {
          await mysqlDb.close();
        } else {
          await db.close();
        }
        console.log('[AURUM] Database connections closed cleanly.');
      } catch (err: any) {
        console.error('[AURUM] Error during shutdown:', err.message);
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[AURUM] Fatal startup failure:', err?.message || err);
  process.exit(1);
});
