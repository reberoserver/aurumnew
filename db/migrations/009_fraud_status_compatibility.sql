-- ============================================================================
-- AURUM PLATFORM — FRAUD FLAGS STATUS ENUM COMPATIBILITY MIGRATION
-- Version: 2026.05.20_v9_fraud_status_compatibility
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, recreates, or resets
--         the fraud_flags table or existing records. Preserves all legacy
--         status values, nullability, and DEFAULT 'OPEN'.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Extend fraud_flags.status ENUM to include CLEARED and CONFIRMED_ABUSE
-- written by referral flag resolution while preserving OPEN,
-- UNDER_INVESTIGATION, DISMISSED, and CONFIRMED.
ALTER TABLE fraud_flags
  MODIFY COLUMN status ENUM(
    'OPEN',
    'UNDER_INVESTIGATION',
    'DISMISSED',
    'CONFIRMED',
    'CLEARED',
    'CONFIRMED_ABUSE'
  ) NULL DEFAULT 'OPEN';
