/**
 * Authoritative AURUM Platform Release & Version Metadata
 * Synchronized automatically with package.json and release-metadata.json by scripts/release.mjs.
 */

export const APP_VERSION = '1.3.6';
export const APP_PREVIOUS_VERSION = '1.3.5';
export const APP_RELEASE_DATE = '2026-11-29';
export const LATEST_MIGRATION_VERSION = '2026.12.08_v27_remove_wallet_credit_approval_mode';

export const RELEASE_PACKAGES = {
  cpanel: `aurum-cpanel-release-v${APP_VERSION}.zip`,
  development: `aurum-development-complete-v${APP_VERSION}.zip`,
  migrations: `aurum-db-migrations-v${APP_VERSION}.zip`,
} as const;
