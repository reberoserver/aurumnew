-- ============================================================================
-- AURUM Migration 019: Department Assignment History & Bilingual Referral Campaigns
-- Target: MariaDB 11.4+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Department Assignment & Supervisor Audit History Table
CREATE TABLE IF NOT EXISTS department_assignment_history (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  previous_department_id VARCHAR(64) NULL,
  new_department_id VARCHAR(64) NULL,
  previous_supervisor_user_id VARCHAR(64) NULL,
  new_supervisor_user_id VARCHAR(64) NULL,
  assigned_by VARCHAR(64) NOT NULL,
  reason TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dah_user (user_id, created_at),
  INDEX idx_dah_new_dept (new_department_id, created_at),
  INDEX idx_dah_prev_dept (previous_department_id, created_at),
  INDEX idx_dah_actor (assigned_by, created_at),
  CONSTRAINT fk_dah_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_dah_actor FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Bilingual Support for Referral Campaigns (preserve existing French/original records)
ALTER TABLE referral_campaigns
  ADD COLUMN IF NOT EXISTS name_fr VARCHAR(150) NULL AFTER name,
  ADD COLUMN IF NOT EXISTS name_en VARCHAR(150) NULL AFTER name_fr,
  ADD COLUMN IF NOT EXISTS description_fr TEXT NULL AFTER description,
  ADD COLUMN IF NOT EXISTS description_en TEXT NULL AFTER description_fr;

UPDATE referral_campaigns
SET name_fr = COALESCE(NULLIF(TRIM(name_fr), ''), 'Programme de parrainage AURUM (1 niveau)'),
    name_en = COALESCE(NULLIF(TRIM(name_en), ''), COALESCE(NULLIF(TRIM(name), ''), 'AURUM One-Level Referral Programme')),
    description_fr = COALESCE(NULLIF(TRIM(description_fr), ''), 'Bonus marketing promotionnel fixe attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.'),
    description_en = COALESCE(NULLIF(TRIM(description_en), ''), COALESCE(NULLIF(TRIM(description), ''), 'Fixed promotional marketing bonus awarded once after a referred member completes a qualifying QA-approved task.'))
WHERE id = 'ref_camp_default';

-- 3. Register Schema Migration
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.21_v19_department_history_and_campaign_bilingual', 'v19_department_history_and_campaign_bilingual');
