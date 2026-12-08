-- ============================================================================
-- AURUM PLATFORM — PHASE 3 ADDITIVE MIGRATION (REFERRAL COMPLETION & PAYOUT CONFIRMATION)
-- Version: 2026.04.10_v5_phase3_referral_completion
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing users, passwords, wallets, payments, or client funding data.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Referred external-client deposit & task-approval evidence + manual payout confirmation columns on referrals
ALTER TABLE referrals
  ADD COLUMN IF NOT EXISTS qualifying_deposit_id VARCHAR(64) NULL AFTER qualifying_reward_approval_id,
  ADD COLUMN IF NOT EXISTS qualifying_task_approval_event_id VARCHAR(64) NULL AFTER qualifying_deposit_id,
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(60) NULL AFTER payout_reference,
  ADD COLUMN IF NOT EXISTS payment_date DATETIME NULL AFTER payment_method,
  ADD COLUMN IF NOT EXISTS payment_notes TEXT NULL AFTER payment_date,
  ADD COLUMN IF NOT EXISTS payment_confirmed TINYINT(1) NOT NULL DEFAULT 0 AFTER payment_notes,
  ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMP NULL DEFAULT NULL AFTER payment_confirmed;

ALTER TABLE referrals
  ADD UNIQUE INDEX IF NOT EXISTS uq_referrals_payout_reference (payout_reference);

-- 2. Qualifying client deposit/task metadata + mandatory manual payout confirmation fields on referral_rewards
ALTER TABLE referral_rewards
  ADD COLUMN IF NOT EXISTS qualifying_task_id VARCHAR(64) NULL AFTER qualifying_submission_id,
  ADD COLUMN IF NOT EXISTS qualifying_deposit_id VARCHAR(64) NULL AFTER qualifying_task_id,
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(60) NULL AFTER payout_reference,
  ADD COLUMN IF NOT EXISTS payment_date DATETIME NULL AFTER payment_method,
  ADD COLUMN IF NOT EXISTS payment_notes TEXT NULL AFTER payment_date,
  ADD COLUMN IF NOT EXISTS payment_confirmed TINYINT(1) NOT NULL DEFAULT 0 AFTER payment_notes,
  ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMP NULL DEFAULT NULL AFTER payment_confirmed;

ALTER TABLE referral_rewards
  ADD UNIQUE INDEX IF NOT EXISTS uq_rr_payout_reference (payout_reference);

-- 3. Update programme description text safely only if untouched default exists
UPDATE referral_campaigns
SET description = 'Fixed promotional marketing bonus awarded once after a referred member completes a qualifying QA-approved task OR a referred external client is verified, makes a confirmed deposit, and has a funded task approved by admin.'
WHERE id = 'ref_camp_default'
  AND description = 'Fixed promotional marketing bonus awarded once after a referred member completes a qualifying QA-approved task.';
