'use strict';

/**
 * AURUM Platform — cPanel / CloudLinux Phusion Passenger Production Entry Point
 *
 * Compatible with Node.js 20.20.2+ (CommonJS).
 * Safely registers local node_modules and CloudLinux nodevenv module paths before
 * delegating directly to the compiled production server bundle: dist-server/server.cjs.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

function registerRuntimeNodePaths(appRoot) {
  const candidates = [];

  // 1. Standard local node_modules inside the application root
  candidates.push(path.join(appRoot, 'node_modules'));

  // 2. Preserve any existing NODE_PATH entries provided by Passenger / shell
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry && entry.trim()) {
        candidates.push(entry.trim());
      }
    }
  }

  // 3. Auto-discover CloudLinux nodevenv sibling directories (e.g. /home/<user>/nodevenv/<app_root>/20/lib/node_modules)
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

const appRoot = __dirname;
registerRuntimeNodePaths(appRoot);

const serverBundlePath = path.resolve(appRoot, 'dist-server', 'server.cjs');
if (!fs.existsSync(serverBundlePath)) {
  console.error(
    `[AURUM-FATAL] Production server bundle not found at ${serverBundlePath}. ` +
      'Verify dist-server/server.cjs was uploaded or run "npm run build".'
  );
  process.exit(1);
}

try {
  module.exports = require(serverBundlePath);
} catch (err) {
  console.error('[AURUM-FATAL] Failed to start dist-server/server.cjs:', err && err.stack ? err.stack : err);
  process.exit(1);
}
