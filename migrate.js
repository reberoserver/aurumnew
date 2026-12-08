'use strict';

/**
 * AURUM Platform — Controlled Database Migration CLI (Node.js 20 CommonJS)
 *
 * Executes schema verification, dry-run validation, or controlled migrations
 * independently from HTTP server startup (Phusion Passenger / cPanel SSH).
 *
 * Usage:
 *   node migrate.js --status     Inspect schema_migrations, pending migrations, and SHA-256 checksums (read-only)
 *   node migrate.js --dry-run    Validate checksums and count pending SQL statements without modifying the DB
 *   node migrate.js --apply      Execute pending migrations sequentially with strict failure isolation
 *   node migrate.js --help       Show CLI usage
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

function registerRuntimeNodePaths(appRoot) {
  const candidates = [path.join(appRoot, 'node_modules')];

  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry && entry.trim()) {
        candidates.push(entry.trim());
      }
    }
  }

  const appName = path.basename(appRoot);
  const parentDir = path.dirname(appRoot);
  const grandParentDir = path.dirname(parentDir);
  const relTwoLevels = path.join(path.basename(parentDir), appName);
  const nodeMajor = process.versions.node.split('.')[0] || '20';
  const envRoots = [
    path.join(parentDir, 'nodevenv', appName),
    path.join(grandParentDir, 'nodevenv', relTwoLevels),
    path.join(grandParentDir, 'nodevenv', appName),
  ];

  for (const envRoot of envRoots) {
    candidates.push(path.join(envRoot, nodeMajor, 'lib', 'node_modules'));
    candidates.push(path.join(envRoot, '20', 'lib', 'node_modules'));
    candidates.push(path.join(envRoot, 'lib', 'node_modules'));
  }

  const resolved = [];
  const seen = new Set();
  for (const dir of candidates) {
    const normalized = path.resolve(dir);
    if (!seen.has(normalized) && fs.existsSync(normalized)) {
      seen.add(normalized);
      resolved.push(normalized);
    }
  }

  if (resolved.length > 0) {
    process.env.NODE_PATH = resolved.join(path.delimiter);
    if (typeof Module._initPaths === 'function') {
      Module._initPaths();
    }
  }
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    [
      'AURUM Controlled Database Migration CLI',
      '',
      'Usage:',
      '  node migrate.js --status                   Inspect schema_migrations state, partial runs & SHA-256 checksums (default, read-only)',
      '  node migrate.js --inspect-staging          Run full read-only staging schema, demo-fixture, referral & financial health audit',
      '  node migrate.js --dry-run                  Verify checksums and inspect pending statements without executing SQL',
      '  node migrate.js --apply                    Execute pending migrations sequentially (halts on partial/failed runs)',
      '  node migrate.js --apply --resume-partial   Resume after manual DB verification of an incomplete/failed migration run',
      '  node migrate.js --recover-v24-fresh-install',
      '                                             Read-only verification checking whether DB is a verified fresh install eligible for V24 without backup',
      '  node migrate.js --recover-v24-fresh-install --confirm-v24-fresh-install [--resume-partial]',
      '                                             Complete V24 on a verified fresh install without fabricating archive rows, digests, or markers',
      '  node migrate.js --recover-v24-plan --backup-db=<db>',
      '                                             Read-only plan verifying a separate pre-V24 backup copy for V24 archive recovery',
      '  node migrate.js --recover-v24-apply --backup-db=<db> --confirm-v24-backup-recovery --plan-digest=<sha256>',
      '                                             Apply operator-approved V24 archive recovery from separate backup copy (never runs V24 DDL)',
    ].join('\n')
  );
  process.exit(0);
}

const KNOWN_EXACT_FLAGS = new Set([
  '--status',
  '--inspect-staging',
  '--dry-run',
  '--apply',
  '--resume-partial',
  '--recover-v24-fresh-install',
  '--confirm-v24-fresh-install',
  '--recover-v24-plan',
  '--recover-v24-apply',
  '--confirm-v24-backup-recovery',
]);

function readFlagValue(argList, prefix) {
  for (let i = 0; i < argList.length; i++) {
    const a = argList[i];
    if (a.startsWith(prefix + '=')) {
      return a.slice(prefix.length + 1);
    }
    if (a === prefix && i + 1 < argList.length) {
      return argList[i + 1];
    }
  }
  return '';
}

const unknownArgs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (KNOWN_EXACT_FLAGS.has(a)) continue;
  if (a.startsWith('--backup-db=') || a.startsWith('--plan-digest=')) continue;
  if ((a === '--backup-db' || a === '--plan-digest') && i + 1 < args.length) {
    i++;
    continue;
  }
  unknownArgs.push(a);
}
if (unknownArgs.length > 0) {
  console.error(`[AURUM-MIGRATE] Unknown argument(s): ${unknownArgs.join(' ')}. Run "node migrate.js --help".`);
  process.exit(1);
}

const flagSet = new Set(args);
const resumePartial = flagSet.has('--resume-partial');
const backupDbArg = readFlagValue(args, '--backup-db');
const planDigestArg = readFlagValue(args, '--plan-digest');
const confirmV24BackupRecovery = flagSet.has('--confirm-v24-backup-recovery');
const confirmV24FreshInstall = flagSet.has('--confirm-v24-fresh-install');

let action = 'status';
if (flagSet.has('--recover-v24-fresh-install')) {
  action = 'recover-v24-fresh-install';
} else if (flagSet.has('--recover-v24-apply')) {
  action = 'recover-v24-apply';
} else if (flagSet.has('--recover-v24-plan')) {
  action = 'recover-v24-plan';
} else if (flagSet.has('--apply')) {
  action = 'apply';
} else if (flagSet.has('--dry-run')) {
  action = 'dry-run';
} else if (flagSet.has('--inspect-staging')) {
  action = 'inspect-staging';
}

const appRoot = __dirname;
registerRuntimeNodePaths(appRoot);

const serverBundlePath = path.resolve(appRoot, 'dist-server', 'server.cjs');
if (!fs.existsSync(serverBundlePath)) {
  console.error(
    `[AURUM-MIGRATE-FATAL] Production server bundle not found at ${serverBundlePath}. Run "npm run build" first.`
  );
  process.exit(1);
}

process.env.AURUM_MIGRATE_ACTION = action;
if (resumePartial) {
  process.env.AURUM_MIGRATE_RESUME_PARTIAL = 'true';
}
if (backupDbArg) {
  process.env.AURUM_V24_BACKUP_DB = backupDbArg;
}
if (planDigestArg) {
  process.env.AURUM_V24_PLAN_DIGEST = planDigestArg;
}
if (confirmV24BackupRecovery) {
  process.env.AURUM_V24_CONFIRM_RECOVERY = 'true';
}
if (confirmV24FreshInstall) {
  process.env.AURUM_V24_CONFIRM_FRESH_INSTALL = 'true';
}
require(serverBundlePath);
