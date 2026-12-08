-- ============================================================================
-- AURUM PLATFORM — CONTROLLED DATABASE MIGRATION V17
-- User Language Preference & Complete Bilingual Content Support (FR / EN / LN)
-- Version: 2026.11.19_v17_user_language_and_bilingual_content
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Preserves all existing user records,
--         canonical status codes, ledger entries, and financial balances.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Persistent user UI language preference on user_profiles (default 'fr')
ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(10) NOT NULL DEFAULT 'fr' AFTER preferred_currency;

UPDATE user_profiles
SET preferred_language = 'fr'
WHERE preferred_language IS NULL
   OR TRIM(preferred_language) = ''
   OR preferred_language NOT IN ('fr', 'en', 'ln');

-- 2. Bilingual metadata columns on task_categories
ALTER TABLE task_categories
  ADD COLUMN IF NOT EXISTS name_fr VARCHAR(150) NULL AFTER name,
  ADD COLUMN IF NOT EXISTS name_en VARCHAR(150) NULL AFTER name_fr,
  ADD COLUMN IF NOT EXISTS description_fr TEXT NULL AFTER description,
  ADD COLUMN IF NOT EXISTS description_en TEXT NULL AFTER description_fr;

-- 3. Bilingual metadata columns on membership_plans
ALTER TABLE membership_plans
  ADD COLUMN IF NOT EXISTS name_fr VARCHAR(150) NULL AFTER name,
  ADD COLUMN IF NOT EXISTS name_en VARCHAR(150) NULL AFTER name_fr,
  ADD COLUMN IF NOT EXISTS description_fr TEXT NULL AFTER description,
  ADD COLUMN IF NOT EXISTS description_en TEXT NULL AFTER description_fr,
  ADD COLUMN IF NOT EXISTS features_fr_json LONGTEXT NULL AFTER features_json,
  ADD COLUMN IF NOT EXISTS features_en_json LONGTEXT NULL AFTER features_fr_json;

-- 4. Bilingual content columns on tasks (demo, company & client tasks)
ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS title_fr VARCHAR(255) NULL AFTER title,
  ADD COLUMN IF NOT EXISTS title_en VARCHAR(255) NULL AFTER title_fr,
  ADD COLUMN IF NOT EXISTS description_fr LONGTEXT NULL AFTER description,
  ADD COLUMN IF NOT EXISTS description_en LONGTEXT NULL AFTER description_fr,
  ADD COLUMN IF NOT EXISTS instructions_fr LONGTEXT NULL AFTER instructions,
  ADD COLUMN IF NOT EXISTS instructions_en LONGTEXT NULL AFTER instructions_fr,
  ADD COLUMN IF NOT EXISTS required_qualifications_fr TEXT NULL AFTER required_qualifications,
  ADD COLUMN IF NOT EXISTS required_qualifications_en TEXT NULL AFTER required_qualifications_fr,
  ADD COLUMN IF NOT EXISTS evidence_requirements_fr TEXT NULL AFTER evidence_requirements,
  ADD COLUMN IF NOT EXISTS evidence_requirements_en TEXT NULL AFTER evidence_requirements_fr,
  ADD COLUMN IF NOT EXISTS deliverable_summary_fr TEXT NULL AFTER deliverable_summary,
  ADD COLUMN IF NOT EXISTS deliverable_summary_en TEXT NULL AFTER deliverable_summary_fr,
  ADD COLUMN IF NOT EXISTS submission_format_fr VARCHAR(255) NULL AFTER submission_format,
  ADD COLUMN IF NOT EXISTS submission_format_en VARCHAR(255) NULL AFTER submission_format_fr,
  ADD COLUMN IF NOT EXISTS review_criteria_fr TEXT NULL AFTER review_criteria,
  ADD COLUMN IF NOT EXISTS review_criteria_en TEXT NULL AFTER review_criteria_fr;

-- 5. Localization keys and parameter payloads on notifications (preserves canonical title/message)
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS title_key VARCHAR(120) NULL AFTER title,
  ADD COLUMN IF NOT EXISTS message_key VARCHAR(120) NULL AFTER message,
  ADD COLUMN IF NOT EXISTS params_json LONGTEXT NULL AFTER type;

-- 6. Idempotent backfill for standard 10 task categories
UPDATE task_categories SET name_fr = 'Études de marché', name_en = 'Market Research', description_en = 'Retail shelf price audits, store stock checks, and point-of-sale studies in Kinshasa and DRC.' WHERE id = 'cat_market_research' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Sondages consommateurs', name_en = 'Consumer Surveys', description_en = 'Structured consumer opinion surveys, mobile network quality barometers, and FMCG studies in DRC.' WHERE id = 'cat_surveys' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Saisie de données', name_en = 'Data Entry', description_en = 'Digitization of CDF commercial slips, inventory normalization, and business directory structuring.' WHERE id = 'cat_data_entry' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Classification de données', name_en = 'Data Classification', description_en = 'E-commerce catalog tagging, FR/LN customer intent annotation, and analytical ledger coding.' WHERE id = 'cat_data_classification' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Tests d''applications', name_en = 'Application Testing', description_en = 'Android/iOS QA testing under Kinshasa 3G/4G conditions and mobile usability audits.' WHERE id = 'cat_app_testing' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Tests de sites web', name_en = 'Website Testing', description_en = 'Multi-screen responsive checks, accessibility verification, and checkout clarity audits.' WHERE id = 'cat_web_testing' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Traduction', name_en = 'Translation', description_en = 'High-accuracy contextual translation across French, Lingala, English, and Swahili.' WHERE id = 'cat_translation' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Assurance qualité de contenu', name_en = 'Content Quality Assurance', description_en = 'French proofreading, bilingual FR/LN verification, and editorial compliance checks.' WHERE id = 'cat_content_qa' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Recherche terrain autorisée', name_en = 'Authorized Field Research', description_en = 'Solar kiosk audits, logistics access checks, and authorized public field counts in Kinshasa.' WHERE id = 'cat_field_research' AND (name_fr IS NULL OR name_en IS NULL);
UPDATE task_categories SET name_fr = 'Vérification d''informations', name_en = 'Information Verification', description_en = 'Confirmation of opening hours, public contacts, and physical locations in Kinshasa.' WHERE id = 'cat_info_verification' AND (name_fr IS NULL OR name_en IS NULL);

-- 7. Record Migration Version V17 idempotently
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.19_v17_user_language_and_bilingual_content', 'user_language_preference_and_bilingual_content');
