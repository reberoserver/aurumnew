-- ============================================================================
-- AURUM PLATFORM — MIGRATION 012 (DRC LOCALIZATION & SAMPLE TASK MARKETPLACE)
-- Target Engine: MariaDB 11.4.13 / MySQL 8.0+ (InnoDB / UTF8MB4)
-- Strictly additive & idempotent: preserves V1-V11 schemas and financial records.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend tasks with DRC market localization, work modes, difficulty, & demo isolation flags
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_demo_enabled TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS demo_client_name VARCHAR(160) NULL,
  ADD COLUMN IF NOT EXISTS market_country VARCHAR(8) NOT NULL DEFAULT 'CD',
  ADD COLUMN IF NOT EXISTS location_city VARCHAR(120) NULL DEFAULT 'Kinshasa',
  ADD COLUMN IF NOT EXISTS work_mode VARCHAR(24) NOT NULL DEFAULT 'FIELD',
  ADD COLUMN IF NOT EXISTS difficulty VARCHAR(24) NOT NULL DEFAULT 'MEDIUM',
  ADD COLUMN IF NOT EXISTS deliverable_summary TEXT NULL,
  ADD COLUMN IF NOT EXISTS submission_format VARCHAR(160) NULL,
  ADD COLUMN IF NOT EXISTS review_criteria TEXT NULL,
  ADD COLUMN IF NOT EXISTS expires_at DATETIME NULL;

ALTER TABLE tasks
  ADD INDEX IF NOT EXISTS idx_tasks_demo_status (is_demo, is_demo_enabled, status, category_id),
  ADD INDEX IF NOT EXISTS idx_tasks_market_filters (market_country, work_mode, difficulty);

-- 2. Extend task_assignments for simulated demo isolation tracking and clean abandonment
ALTER TABLE task_assignments
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS demo_reward_simulated BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cancelled_at DATETIME NULL;

ALTER TABLE task_assignments
  ADD INDEX IF NOT EXISTS idx_task_assignments_demo_user (is_demo, user_id, status);

-- 3. Extend task_submissions for simulated demo QA review outcomes without real wallet mutation
ALTER TABLE task_submissions
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS demo_reward_simulated BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reviewed_at DATETIME NULL,
  ADD COLUMN IF NOT EXISTS reviewed_by VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS review_feedback TEXT NULL;

ALTER TABLE task_submissions
  ADD INDEX IF NOT EXISTS idx_task_submissions_demo_status (is_demo, status, user_id);

-- 4. Additive DRC Market & Demo Marketplace Feature Flags (never overwrites existing legacy settings)
INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category)
VALUES
  ('MARKET_COUNTRY', 'CD', 'STRING', 'LOCALIZATION'),
  ('LAUNCH_CITY', 'Kinshasa', 'STRING', 'LOCALIZATION'),
  ('TIMEZONE', 'Africa/Kinshasa', 'STRING', 'LOCALIZATION'),
  ('DEFAULT_LANGUAGE', 'fr', 'STRING', 'LOCALIZATION'),
  ('DEMO_MARKETPLACE_ENABLED', 'true', 'BOOLEAN', 'MARKETPLACE'),
  ('MINIMUM_PAYOUT_CDF', '15000', 'INT', 'FINANCE');
