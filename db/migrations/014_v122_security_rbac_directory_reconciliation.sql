-- ============================================================================
-- AURUM Platform — Controlled Database Migration V14
-- v1.2.2 Security Hardening, Demo Admin RBAC Separation, Directory Evidence Governance & CDF Launch Defaults
-- Version: 2026.07.05_v14_security_rbac_directory_reconciliation
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Credential rotation & staging credential governance on users
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS must_rotate_password TINYINT(1) NOT NULL DEFAULT 0 AFTER password_hash,
  ADD COLUMN IF NOT EXISTS password_rotated_at DATETIME NULL AFTER must_rotate_password,
  ADD INDEX IF NOT EXISTS idx_users_demo_rotation (is_demo, must_rotate_password);

-- 2. Dedicated Restricted Demo Administrator RBAC Role (never granted production permissions)
INSERT IGNORE INTO roles (id, name, description)
VALUES (
  'ROLE_DEMO_ADMIN',
  'Demo Sandbox Administrator',
  'Restricted administrator permitted strictly to manage demo tasks, demo submissions, demo directory entries, demo analytics, and demo accounts'
);

INSERT IGNORE INTO permissions (id, code, module, description)
VALUES (
  'perm_demo_sandbox',
  'demo:sandbox_manage',
  'demo',
  'Manage isolated demonstration marketplace, demo submissions, demo directory records, demo analytics, and demo member accounts'
);

INSERT IGNORE INTO role_permissions (role_id, permission_id)
VALUES
  ('ROLE_DEMO_ADMIN', 'perm_demo_sandbox'),
  ('ROLE_SUPER_ADMIN', 'perm_demo_sandbox');

-- Remove unrestricted production admin roles from any demonstration user accounts
DELETE FROM user_roles
WHERE user_id IN (SELECT id FROM users WHERE is_demo = 1)
  AND role_id IN ('ROLE_SUPER_ADMIN', 'ROLE_FINANCE_ADMIN');

-- Assign dedicated restricted ROLE_DEMO_ADMIN to seeded demo admin accounts when present
INSERT IGNORE INTO user_roles (user_id, role_id)
SELECT id, 'ROLE_DEMO_ADMIN'
FROM users
WHERE id IN ('usr_demo_adm_01', 'usr_demo_adm_02')
  AND is_demo = 1;

-- 3. Business Directory 4-Class Governance & Verifiable Evidence Columns
ALTER TABLE business_directory
  MODIFY COLUMN record_type VARCHAR(48) NOT NULL DEFAULT 'UNVERIFIED_PROSPECT',
  ADD COLUMN IF NOT EXISTS evidence_type VARCHAR(64) NULL AFTER source_url,
  ADD COLUMN IF NOT EXISTS verification_notes TEXT NULL AFTER evidence_type,
  ADD COLUMN IF NOT EXISTS next_review_at DATETIME NULL AFTER reviewed_at;

ALTER TABLE business_directory_events
  ADD COLUMN IF NOT EXISTS evidence_type VARCHAR(64) NULL AFTER new_status,
  ADD COLUMN IF NOT EXISTS source_url VARCHAR(500) NULL AFTER evidence_type;

-- Reclassify verified public institutions accurately & disallow unsubstantiated verified flags
UPDATE business_directory
SET
  record_type = 'VERIFIED_PUBLIC_INSTITUTION',
  evidence_type = COALESCE(NULLIF(TRIM(evidence_type), ''), 'OFFICIAL_PUBLIC_INSTITUTION_SITE'),
  verification_notes = COALESCE(
    NULLIF(TRIM(verification_notes), ''),
    'Reclassified as verified public institution from official public institutional portal; does not represent an AURUM commercial client.'
  )
WHERE id IN ('bd_pub_bcc_kin', 'bd_pub_unikin_lemba', 'bd_pub_anapi_gombe', 'bd_pub_snel_gombe');

UPDATE business_directory
SET
  evidence_type = COALESCE(NULLIF(TRIM(evidence_type), ''), 'OFFICIAL_CHAMBER_REGISTRY'),
  verification_notes = COALESCE(
    NULLIF(TRIM(verification_notes), ''),
    'Verified from official Federation des Entreprises du Congo public portal; does not represent an AURUM commercial client.'
  )
WHERE id = 'bd_pub_fec_gombe';

UPDATE business_directory
SET
  record_type = 'UNVERIFIED_PROSPECT',
  verification_status = 'PENDING_REVIEW'
WHERE is_demo = 0
  AND verification_status = 'VERIFIED'
  AND (
    source_url IS NULL
    OR TRIM(source_url) = ''
    OR evidence_type IS NULL
    OR TRIM(evidence_type) = ''
    OR evidence_type = 'WEBSITE_URL'
  );

-- 4. Ensure primary launch currency setting reflects CDF when unchanged from legacy default
UPDATE system_settings
SET setting_value = 'CDF'
WHERE setting_key = 'DEFAULT_CURRENCY'
  AND setting_value = 'RWF';

-- 5. Record Migration Version V14 (ensure version column supports full semantic migration tag)
ALTER TABLE schema_migrations
  MODIFY COLUMN version VARCHAR(100) NOT NULL;

INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.07.05_v14_security_rbac_directory_reconciliation', 'v14_security_rbac_directory_and_demo_reconciliation');
