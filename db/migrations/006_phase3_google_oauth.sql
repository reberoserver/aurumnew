-- ============================================================================
-- AURUM PLATFORM — PHASE 3 ADDITIVE MIGRATION (GOOGLE OAUTH 2.0 / OIDC)
-- Version: 2026.04.20_v6_google_oauth
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing users, passwords, roles, wallets, payments, or client data.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Add optional Google OpenID Connect subject identifier & auth provider tracking on users
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255) NULL AFTER password_hash,
  ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(30) NOT NULL DEFAULT 'LOCAL' AFTER google_sub;

ALTER TABLE users
  ADD UNIQUE INDEX IF NOT EXISTS uq_users_google_sub (google_sub);
