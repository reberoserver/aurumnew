-- ============================================================================
-- AURUM PLATFORM — CONTROLLED DATABASE MIGRATION V18
-- Departmental Organization, Staff Department Assignment & Departmental RBAC
-- Version: 2026.11.20_v18_departments_and_departmental_rbac
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Department membership never grants
--         unrestricted permissions; roles & individual overrides govern access.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Create canonical departments table
CREATE TABLE IF NOT EXISTS departments (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  name_fr VARCHAR(150) NULL,
  name_en VARCHAR(150) NULL,
  name_ln VARCHAR(150) NULL,
  description TEXT NULL,
  description_fr TEXT NULL,
  description_en TEXT NULL,
  manager_user_id VARCHAR(64) NULL,
  is_system TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_departments_active (is_active, code),
  INDEX idx_departments_manager (manager_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Extend user_profiles for staff department & supervisor association (idempotent)
ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS department_id VARCHAR(64) NULL AFTER preferred_language,
  ADD COLUMN IF NOT EXISTS supervisor_user_id VARCHAR(64) NULL AFTER department_id,
  ADD COLUMN IF NOT EXISTS department_assigned_at DATETIME NULL AFTER supervisor_user_id,
  ADD COLUMN IF NOT EXISTS department_assigned_by VARCHAR(64) NULL AFTER department_assigned_at;

ALTER TABLE user_profiles
  ADD INDEX IF NOT EXISTS idx_up_department (department_id),
  ADD INDEX IF NOT EXISTS idx_up_supervisor (supervisor_user_id);

-- 3. Seed 7 canonical organizational departments (idempotent)
INSERT IGNORE INTO departments (
  id, code, name, name_fr, name_en, name_ln, description, description_fr, description_en, is_system, is_active
) VALUES
  (
    'DEPT_EXEC',
    'EXECUTIVE_MANAGEMENT',
    'Executive Management',
    'Direction Générale',
    'Executive Management',
    'Boyangeli Monene',
    'Executive platform governance, strategic reporting, and cross-department oversight',
    'Gouvernance exécutive de la plateforme, synthèses stratégiques et supervision transversale',
    'Executive platform governance, strategic reporting, and cross-department oversight',
    1,
    1
  ),
  (
    'DEPT_ADMIN',
    'ADMINISTRATION',
    'Administration',
    'Administration Générale',
    'Administration',
    'Boyangeli ya Misala',
    'Staff onboarding, identity lifecycle, system settings, and RBAC coordination',
    'Gestion du personnel, cycle de vie des comptes, paramètres système et coordination RBAC',
    'Staff onboarding, identity lifecycle, system settings, and RBAC coordination',
    1,
    1
  ),
  (
    'DEPT_FINANCE',
    'FINANCE_TREASURY',
    'Finance and Treasury',
    'Finance et Trésorerie',
    'Finance and Treasury',
    'Mbongo mpe Trésorerie',
    'Wallet custody oversight, company funding reserves, reconciliation, and Friday payouts',
    'Supervision des portefeuilles, réserves d''entreprise, rapprochements et paiements du vendredi',
    'Wallet custody oversight, company funding reserves, reconciliation, and Friday payouts',
    1,
    1
  ),
  (
    'DEPT_OPS',
    'OPERATIONS',
    'Operations',
    'Opérations',
    'Operations',
    'Misala ya Mokolo na Mokolo',
    'Day-to-day operational coordination, QA review workflows, and client execution',
    'Coordination opérationnelle quotidienne, flux de contrôle qualité QA et suivi d''exécution',
    'Day-to-day operational coordination, QA review workflows, and client execution',
    1,
    1
  ),
  (
    'DEPT_MARKETPLACE',
    'MARKETPLACE',
    'Marketplace',
    'Place de Marché',
    'Marketplace',
    'Zando ya Misala',
    'Task campaigns, external business clients, directory verification, and worker quality',
    'Campagnes de missions, clients entreprises, vérification annuaire et qualité des contributeurs',
    'Task campaigns, external business clients, directory verification, and worker quality',
    1,
    1
  ),
  (
    'DEPT_COMPLIANCE',
    'COMPLIANCE_RISK',
    'Compliance and Risk',
    'Conformité et Risques',
    'Compliance and Risk',
    'Mibeko mpe Botali Bokosi',
    'KYC verification, fraud monitoring, investigations, disputes, and regulatory audit',
    'Vérification KYC, surveillance anti-fraude, enquêtes, litiges et piste d''audit réglementaire',
    'KYC verification, fraud monitoring, investigations, disputes, and regulatory audit',
    1,
    1
  ),
  (
    'DEPT_SUPPORT',
    'CUSTOMER_SUPPORT',
    'Customer Support',
    'Support Client',
    'Customer Support',
    'Lisalisi ya Basali',
    'Member assistance, subscription support, KYC guidance, and dispute intake',
    'Assistance aux membres, suivi des abonnements, accompagnement KYC et prise en charge des litiges',
    'Member assistance, subscription support, KYC guidance, and dispute intake',
    1,
    1
  );

-- 4. Seed departmental RBAC permissions (idempotent)
INSERT IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active) VALUES
  ('perm_departments_view', 'departments.view', 'departments.view', 'View Departments & Roster', 'departments', 'View organizational departments, managers, and departmental staff rosters', 1),
  ('perm_departments_manage', 'departments.manage', 'departments.manage', 'Manage Departments', 'departments', 'Create, rename, activate/deactivate departments and designate department managers', 1),
  ('perm_departments_assign', 'departments.assign', 'departments.assign', 'Assign Staff to Departments', 'departments', 'Assign or update staff department memberships and reporting supervisors', 1);

-- 5. Bind departmental permissions cleanly per role (idempotent)
INSERT IGNORE INTO role_permissions (id, role_id, permission_id, granted_by) VALUES
  ('rp_ROLE_SUPER_ADMIN_perm_departments_view', 'ROLE_SUPER_ADMIN', 'perm_departments_view', 'SYSTEM_V18'),
  ('rp_ROLE_SUPER_ADMIN_perm_departments_manage', 'ROLE_SUPER_ADMIN', 'perm_departments_manage', 'SYSTEM_V18'),
  ('rp_ROLE_SUPER_ADMIN_perm_departments_assign', 'ROLE_SUPER_ADMIN', 'perm_departments_assign', 'SYSTEM_V18'),
  ('rp_ROLE_ADMIN_perm_departments_view', 'ROLE_ADMIN', 'perm_departments_view', 'SYSTEM_V18'),
  ('rp_ROLE_ADMIN_perm_departments_assign', 'ROLE_ADMIN', 'perm_departments_assign', 'SYSTEM_V18'),
  ('rp_ROLE_FINANCE_ADMIN_perm_departments_view', 'ROLE_FINANCE_ADMIN', 'perm_departments_view', 'SYSTEM_V18'),
  ('rp_ROLE_FINANCE_MANAGER_perm_departments_view', 'ROLE_FINANCE_MANAGER', 'perm_departments_view', 'SYSTEM_V18'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_departments_view', 'ROLE_OPERATIONS_MANAGER', 'perm_departments_view', 'SYSTEM_V18'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_departments_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_departments_view', 'SYSTEM_V18');

-- 6. Record Migration Version V18 idempotently
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.20_v18_departments_and_departmental_rbac', 'v18_departments_and_departmental_rbac');
