-- ============================================================================
-- AURUM Migration 020: User Management Lifecycle, Password Reset Tokens & Granular RBAC Delegation
-- Target: MariaDB 11.4+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never removes existing accounts, roles, or balances.
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Extend users table with explicit account classification and login/creator metadata
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_type VARCHAR(32) NOT NULL DEFAULT 'MEMBER' AFTER status,
  ADD COLUMN IF NOT EXISTS last_login_at DATETIME NULL AFTER email_verified_at,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64) NULL AFTER is_demo;

ALTER TABLE users
  ADD INDEX IF NOT EXISTS idx_users_account_type (account_type, status),
  ADD INDEX IF NOT EXISTS idx_users_last_login (last_login_at);

-- 2. Backfill account_type idempotently based on existing active roles
UPDATE users u
SET account_type = CASE
  WHEN EXISTS (
    SELECT 1 FROM user_roles ur
    WHERE ur.user_id = u.id AND COALESCE(ur.is_active, 1) = 1
      AND ur.role_id IN ('ROLE_SUPER_ADMIN', 'ROLE_ADMIN', 'ROLE_DEMO_ADMIN')
  ) THEN 'ADMINISTRATOR'
  WHEN EXISTS (
    SELECT 1 FROM user_roles ur
    WHERE ur.user_id = u.id AND COALESCE(ur.is_active, 1) = 1
      AND ur.role_id NOT IN ('ROLE_MEMBER', 'ROLE_CLIENT', 'ROLE_SUPER_ADMIN', 'ROLE_ADMIN', 'ROLE_DEMO_ADMIN')
  ) THEN 'STAFF'
  WHEN EXISTS (
    SELECT 1 FROM user_roles ur
    WHERE ur.user_id = u.id AND COALESCE(ur.is_active, 1) = 1
      AND ur.role_id = 'ROLE_CLIENT'
  ) THEN 'CLIENT'
  ELSE 'MEMBER'
END
WHERE u.account_type IS NULL OR u.account_type = '' OR u.account_type = 'MEMBER';

-- 3. Secure Password Reset & Account Invitation Token Store (SHA-256 hashed tokens only)
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  purpose VARCHAR(32) NOT NULL DEFAULT 'PASSWORD_RESET',
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  requested_ip VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_prt_user (user_id, created_at),
  INDEX idx_prt_expires (expires_at, used_at),
  CONSTRAINT fk_prt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Granular Account Creation & Scoped Role Delegation Permissions
INSERT IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active) VALUES
  ('perm_users_create_member', 'users.create_member', 'users.create_member', 'Create Member Accounts', 'users', 'Create standard member accounts with baseline wallet profile', 1),
  ('perm_users_create_staff', 'users.create_staff', 'users.create_staff', 'Create Operational Staff Accounts', 'users', 'Create non-financial staff accounts with permitted roles and department', 1),
  ('perm_users_create_client', 'users.create_client', 'users.create_client', 'Create Business Client Accounts', 'users', 'Create external business client accounts with zero-balance funding account', 1),
  ('perm_users_create_admin', 'users.create_admin', 'users.create_admin', 'Create Administrator Accounts', 'users', 'Create privileged platform administrator accounts', 1),
  ('perm_roles_assign_operational', 'roles.assign_operational', 'roles.assign_operational', 'Assign Operational Roles', 'roles', 'Assign or revoke non-financial operational and QA roles within own permissions', 1),
  ('perm_roles_assign_financial', 'roles.assign_financial', 'roles.assign_financial', 'Assign Financial Roles', 'roles', 'Assign or revoke financial and treasury roles within own permissions', 1),
  ('perm_roles_assign_compliance', 'roles.assign_compliance', 'roles.assign_compliance', 'Assign Compliance Roles', 'roles', 'Assign or revoke compliance and risk roles within own permissions', 1),
  ('perm_roles_assign_administrative', 'roles.assign_administrative', 'roles.assign_administrative', 'Assign Administrative Roles', 'roles', 'Assign or revoke administrative roles within strict privilege boundaries', 1);

-- 5. Default Bindings for ROLE_SUPER_ADMIN and ROLE_ADMIN (SYSTEM_V20)
INSERT IGNORE INTO role_permissions (id, role_id, permission_id, granted_by) VALUES
  ('rp_ROLE_SUPER_ADMIN_perm_users_create_member', 'ROLE_SUPER_ADMIN', 'perm_users_create_member', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_users_create_staff', 'ROLE_SUPER_ADMIN', 'perm_users_create_staff', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_users_create_client', 'ROLE_SUPER_ADMIN', 'perm_users_create_client', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_users_create_admin', 'ROLE_SUPER_ADMIN', 'perm_users_create_admin', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_roles_assign_operational', 'ROLE_SUPER_ADMIN', 'perm_roles_assign_operational', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_roles_assign_financial', 'ROLE_SUPER_ADMIN', 'perm_roles_assign_financial', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_roles_assign_compliance', 'ROLE_SUPER_ADMIN', 'perm_roles_assign_compliance', 'SYSTEM_V20'),
  ('rp_ROLE_SUPER_ADMIN_perm_roles_assign_administrative', 'ROLE_SUPER_ADMIN', 'perm_roles_assign_administrative', 'SYSTEM_V20'),
  ('rp_ROLE_ADMIN_perm_users_create_member', 'ROLE_ADMIN', 'perm_users_create_member', 'SYSTEM_V20'),
  ('rp_ROLE_ADMIN_perm_users_create_staff', 'ROLE_ADMIN', 'perm_users_create_staff', 'SYSTEM_V20'),
  ('rp_ROLE_ADMIN_perm_users_create_client', 'ROLE_ADMIN', 'perm_users_create_client', 'SYSTEM_V20'),
  ('rp_ROLE_ADMIN_perm_roles_view', 'ROLE_ADMIN', 'perm_roles_view', 'SYSTEM_V20'),
  ('rp_ROLE_ADMIN_perm_roles_assign_operational', 'ROLE_ADMIN', 'perm_roles_assign_operational', 'SYSTEM_V20');

-- 6. Register Schema Migration
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.22_v20_user_management_password_reset_rbac_delegation', 'v20_user_management_password_reset_rbac_delegation');
