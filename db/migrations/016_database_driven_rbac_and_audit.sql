-- ============================================================================
-- AURUM PLATFORM — CONTROLLED DATABASE MIGRATION V16
-- Database-Driven Role-Based Access Control (RBAC), Individual Permission Overrides & Admin Audit Logs
-- Version: 2026.07.25_v16_database_driven_rbac_and_audit
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Preserves all existing roles,
--         assignments, users, and financial/wallet records.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend roles table for canonical role_code, role_name, system protection & active status
ALTER TABLE roles
  ADD COLUMN IF NOT EXISTS role_code VARCHAR(64) NULL AFTER id,
  ADD COLUMN IF NOT EXISTS role_name VARCHAR(120) NULL AFTER role_code,
  ADD COLUMN IF NOT EXISTS is_system_role TINYINT(1) NOT NULL DEFAULT 0 AFTER description,
  ADD COLUMN IF NOT EXISTS is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER is_system_role;

ALTER TABLE roles
  ADD UNIQUE INDEX IF NOT EXISTS uq_roles_role_code (role_code);

UPDATE roles
SET
  role_code = COALESCE(NULLIF(TRIM(role_code), ''), CASE WHEN id LIKE 'ROLE_%' THEN SUBSTRING(id, 6) ELSE UPPER(REPLACE(id, ' ', '_')) END),
  role_name = COALESCE(NULLIF(TRIM(role_name), ''), name),
  is_system_role = CASE
    WHEN id IN (
      'ROLE_SUPER_ADMIN', 'ROLE_ADMIN', 'ROLE_FINANCE_ADMIN', 'ROLE_FINANCE_MANAGER',
      'ROLE_FINANCE_OFFICER', 'ROLE_OPERATIONS_MANAGER', 'ROLE_OPERATIONS_OFFICER',
      'ROLE_REVIEWER', 'ROLE_COMPLIANCE_OFFICER', 'ROLE_CUSTOMER_SUPPORT',
      'ROLE_DEMO_ADMIN', 'ROLE_MEMBER', 'ROLE_CLIENT'
    ) THEN 1
    ELSE is_system_role
  END
WHERE role_code IS NULL OR role_name IS NULL;

-- 2. Extend permissions table for permission_code, permission_name & active toggle
ALTER TABLE permissions
  ADD COLUMN IF NOT EXISTS permission_code VARCHAR(100) NULL AFTER code,
  ADD COLUMN IF NOT EXISTS permission_name VARCHAR(150) NULL AFTER permission_code,
  ADD COLUMN IF NOT EXISTS is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER description;

ALTER TABLE permissions
  ADD UNIQUE INDEX IF NOT EXISTS uq_permissions_permission_code (permission_code);

UPDATE permissions
SET
  permission_code = COALESCE(NULLIF(TRIM(permission_code), ''), code),
  permission_name = COALESCE(NULLIF(TRIM(permission_name), ''), code)
WHERE permission_code IS NULL OR permission_name IS NULL;

-- 3. Extend role_permissions table with surrogate id, granted_at & granted_by audit metadata
ALTER TABLE role_permissions
  ADD COLUMN IF NOT EXISTS id VARCHAR(64) NULL FIRST,
  ADD COLUMN IF NOT EXISTS granted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP AFTER permission_id,
  ADD COLUMN IF NOT EXISTS granted_by VARCHAR(64) NULL AFTER granted_at;

ALTER TABLE role_permissions
  ADD INDEX IF NOT EXISTS idx_rp_id (id);

UPDATE role_permissions
SET id = CONCAT('rp_', role_id, '_', permission_id)
WHERE id IS NULL OR id = '';

-- 4. Extend user_roles table with surrogate id, expires_at, is_active & reason
ALTER TABLE user_roles
  ADD COLUMN IF NOT EXISTS id VARCHAR(64) NULL FIRST,
  ADD COLUMN IF NOT EXISTS expires_at DATETIME NULL AFTER assigned_at,
  ADD COLUMN IF NOT EXISTS is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER expires_at,
  ADD COLUMN IF NOT EXISTS reason VARCHAR(500) NULL AFTER is_active;

ALTER TABLE user_roles
  ADD INDEX IF NOT EXISTS idx_user_roles_active (user_id, is_active, expires_at),
  ADD INDEX IF NOT EXISTS idx_user_roles_id (id);

UPDATE user_roles
SET id = CONCAT('ur_', user_id, '_', role_id)
WHERE id IS NULL OR id = '';

-- 5. Individual User Permission Overrides (ALLOW / DENY with reason, actor, expiry & revocation)
CREATE TABLE IF NOT EXISTS user_permissions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  permission_id VARCHAR(64) NOT NULL,
  effect ENUM('ALLOW', 'DENY') NOT NULL,
  reason VARCHAR(500) NOT NULL,
  granted_by VARCHAR(64) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  expires_at DATETIME NULL,
  revoked_by VARCHAR(64) NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_user_permission (user_id, permission_id),
  INDEX idx_up_user_active (user_id, is_active, expires_at),
  INDEX idx_up_permission (permission_id),
  CONSTRAINT fk_up_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_up_permission FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Dedicated Administrative & RBAC Audit Log Table
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  actor_user_id VARCHAR(64) NOT NULL,
  target_user_id VARCHAR(64) NULL,
  target_role_id VARCHAR(64) NULL,
  action VARCHAR(100) NOT NULL,
  module VARCHAR(64) NOT NULL,
  permission_code VARCHAR(100) NULL,
  old_value LONGTEXT NULL,
  new_value LONGTEXT NULL,
  reason VARCHAR(500) NULL,
  ip_address VARCHAR(45) NULL,
  user_agent TEXT NULL,
  correlation_id VARCHAR(128) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_aal_actor (actor_user_id, created_at),
  INDEX idx_aal_target_user (target_user_id, created_at),
  INDEX idx_aal_target_role (target_role_id, created_at),
  INDEX idx_aal_module_action (module, action, created_at),
  CONSTRAINT fk_aal_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Seed Canonical System Roles (idempotent)
INSERT IGNORE INTO roles (id, role_code, role_name, name, description, is_system_role, is_active) VALUES
  ('ROLE_SUPER_ADMIN', 'SUPER_ADMIN', 'Super Administrator', 'Super Administrator', 'Full system governance, security, RBAC management, configuration, and platform oversight', 1, 1),
  ('ROLE_ADMIN', 'ADMIN', 'Platform Administrator', 'Platform Administrator', 'General executive, member, membership, marketplace, and operational administration without unrestricted financial controls', 1, 1),
  ('ROLE_FINANCE_ADMIN', 'FINANCE_ADMIN', 'Finance Administrator', 'Finance Administrator', 'Treasury, wallet oversight, company funding, payment batch reconciliation, and Friday payout controls', 1, 1),
  ('ROLE_FINANCE_MANAGER', 'FINANCE_MANAGER', 'Finance Manager', 'Finance Manager', 'Senior treasury supervision, wallet operations, funding approvals, reconciliation, and payout review', 1, 1),
  ('ROLE_FINANCE_OFFICER', 'FINANCE_OFFICER', 'Finance Officer', 'Finance Officer', 'Read-only wallet & funding inspection, financial reconciliation preparation, payout preparation, and reporting', 1, 1),
  ('ROLE_OPERATIONS_MANAGER', 'OPERATIONS_MANAGER', 'Operations Manager', 'Operations Manager', 'Marketplace operations, tasks, QA submissions, client task approvals, directory governance, and dispute management', 1, 1),
  ('ROLE_OPERATIONS_OFFICER', 'OPERATIONS_OFFICER', 'Operations Officer', 'Operations Officer', 'Day-to-day marketplace task setup, submission review, client directory updates without financial permissions', 1, 1),
  ('ROLE_REVIEWER', 'REVIEWER', 'Task Quality Reviewer', 'Task Quality Reviewer', 'Submission inspection, verification of evidence, and QA approval decisions', 1, 1),
  ('ROLE_COMPLIANCE_OFFICER', 'COMPLIANCE_OFFICER', 'Compliance Officer', 'Compliance Officer', 'KYC verification, fraud monitoring, risk investigations, disputes, and audit log inspection', 1, 1),
  ('ROLE_CUSTOMER_SUPPORT', 'CUSTOMER_SUPPORT', 'Customer Support', 'Customer Support', 'Restricted user profile viewing, membership status support, KYC status inspection, and dispute support', 1, 1),
  ('ROLE_DEMO_ADMIN', 'DEMO_ADMIN', 'Demo Sandbox Administrator', 'Demo Sandbox Administrator', 'Restricted administrator permitted strictly to manage demo tasks, demo submissions, demo directory entries, demo analytics, and demo accounts', 1, 1),
  ('ROLE_MEMBER', 'MEMBER', 'Platform Member', 'Platform Member', 'Standard platform subscriber with access to own dashboard, tasks, wallet, memberships, KYC, referrals, and disputes', 1, 1),
  ('ROLE_CLIENT', 'CLIENT', 'External Client', 'External Client', 'Business client account with prepaid task funding ledger and campaign management access', 1, 1);

-- 8. Seed Granular Permissions Catalog (idempotent)
INSERT IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active) VALUES
  ('perm_dashboard_view', 'dashboard.view', 'dashboard.view', 'View Executive Dashboard', 'dashboard', 'View administrative executive overview and operational summary metrics', 1),
  ('perm_reports_view', 'reports.view', 'reports.view', 'View Analytics & Reports', 'reports', 'View platform analytics, cohort retention, and performance reports', 1),
  ('perm_reports_export', 'reports.export', 'reports.export', 'Export Ledgers & Reports', 'reports', 'Export financial ledger statements and operational reports in CSV/JSON', 1),
  ('perm_users_view', 'users.view', 'users.view', 'View Users & Members', 'users', 'Inspect user accounts, profiles, and membership statuses', 1),
  ('perm_users_create', 'users.create', 'users.create', 'Create User / Staff Accounts', 'users', 'Create new administrative or member accounts with validated roles', 1),
  ('perm_users_update', 'users.update', 'users.update', 'Update User Profiles', 'users', 'Edit user profile attributes and administrative metadata', 1),
  ('perm_users_suspend', 'users.suspend', 'users.suspend', 'Suspend / Reactivate Users', 'users', 'Suspend, reactivate, or update user account status', 1),
  ('perm_users_delete', 'users.delete', 'users.delete', 'Deactivate / Archive Users', 'users', 'Deactivate non-financial user accounts', 1),
  ('perm_memberships_view', 'memberships.view', 'memberships.view', 'View Memberships & Plans', 'memberships', 'Inspect subscription plans and member subscription history', 1),
  ('perm_memberships_manage', 'memberships.manage', 'memberships.manage', 'Manage Memberships & Plans', 'memberships', 'Manage subscription plans and subscriber statuses', 1),
  ('perm_kyc_view', 'kyc.view', 'kyc.view', 'View KYC Submissions', 'kyc', 'Inspect member identity verification submissions and documents', 1),
  ('perm_kyc_review', 'kyc.review', 'kyc.review', 'Review & Verify KYC', 'kyc', 'Approve or reject member identity verification submissions', 1),
  ('perm_roles_view', 'roles.view', 'roles.view', 'View Roles', 'roles', 'View system and custom roles and role-to-user assignments', 1),
  ('perm_roles_manage', 'roles.manage', 'roles.manage', 'Manage Roles & Assignments', 'roles', 'Create/edit/toggle roles and assign or revoke user roles', 1),
  ('perm_permissions_view', 'permissions.view', 'permissions.view', 'View Permissions & Matrix', 'permissions', 'View granular permissions catalog and individual user overrides', 1),
  ('perm_permissions_manage', 'permissions.manage', 'permissions.manage', 'Manage Permissions & Overrides', 'permissions', 'Update role permissions and grant/revoke individual ALLOW/DENY overrides', 1),
  ('perm_wallets_view', 'wallets.view', 'wallets.view', 'View Wallets & Transactions', 'wallets', 'Inspect member wallet balances and transaction ledgers', 1),
  ('perm_wallets_credit', 'wallets.credit', 'wallets.credit', 'Credit Member Wallets', 'wallets', 'Initiate manual wallet credit top-ups subject to dual-control thresholds', 1),
  ('perm_wallets_debit', 'wallets.debit', 'wallets.debit', 'Debit / Reverse Member Wallets', 'wallets', 'Initiate manual wallet debits or compensating reversals', 1),
  ('perm_wallets_freeze', 'wallets.freeze', 'wallets.freeze', 'Freeze Member Wallets', 'wallets', 'Place compliance or security holds on member wallets', 1),
  ('perm_wallets_unfreeze', 'wallets.unfreeze', 'wallets.unfreeze', 'Unfreeze Member Wallets', 'wallets', 'Lift wallet holds after verification or clearance', 1),
  ('perm_wallets_approve', 'wallets.approve', 'wallets.approve', 'Approve Wallet Adjustments', 'wallets', 'Approve or reject dual-control wallet adjustments and reversals (SoD enforced)', 1),
  ('perm_finance_view', 'finance.view', 'finance.view', 'View Treasury & Finance', 'finance', 'Inspect treasury status, liabilities, and reserve summaries', 1),
  ('perm_finance_reconcile', 'finance.reconcile', 'finance.reconcile', 'Financial Reconciliation', 'finance', 'Inspect and run wallet-to-ledger invariant reconciliation checks', 1),
  ('perm_funding_view', 'funding.view', 'funding.view', 'View Company Funding & Reserves', 'funding', 'View company funding allocations, reserves, and ledger movements', 1),
  ('perm_funding_manage', 'funding.manage', 'funding.manage', 'Register & Submit Company Funding', 'funding', 'Create company funding allocations and submit evidence for verification', 1),
  ('perm_funding_verify', 'funding.verify', 'funding.verify', 'Verify Company Funding Evidence', 'funding', 'Independently verify evidence for company funding allocations (SoD enforced)', 1),
  ('perm_funding_approve', 'funding.approve', 'funding.approve', 'Approve Company Funding Activation', 'funding', 'Authorize activation, suspension, or closure of verified funding reserves (SoD enforced)', 1),
  ('perm_payouts_view', 'payouts.view', 'payouts.view', 'View Payouts & Withdrawals', 'payouts', 'Inspect Friday payout batches and withdrawal request queues', 1),
  ('perm_payouts_prepare', 'payouts.prepare', 'payouts.prepare', 'Prepare Payout Batches', 'payouts', 'Generate weekly Thursday/Friday payout settlement batches', 1),
  ('perm_payouts_approve', 'payouts.approve', 'payouts.approve', 'Approve Payouts & Withdrawals', 'payouts', 'Authorize pending payout batches and withdrawal approvals (SoD enforced)', 1),
  ('perm_payouts_reject', 'payouts.reject', 'payouts.reject', 'Reject / Cancel Payouts', 'payouts', 'Reject or cancel pending withdrawal and payout requests', 1),
  ('perm_payouts_execute', 'payouts.execute', 'payouts.execute', 'Execute Payout Disbursement', 'payouts', 'Mark approved withdrawals and payout items as disbursed/settled', 1),
  ('perm_tasks_view', 'tasks.view', 'tasks.view', 'View Marketplace Tasks', 'tasks', 'View internal marketplace tasks, categories, and budgets', 1),
  ('perm_tasks_create', 'tasks.create', 'tasks.create', 'Create Tasks', 'tasks', 'Create new marketplace tasks', 1),
  ('perm_tasks_manage', 'tasks.manage', 'tasks.manage', 'Manage & Publish Tasks', 'tasks', 'Publish, update, pause, and close marketplace tasks', 1),
  ('perm_submissions_view', 'submissions.view', 'submissions.view', 'View Submissions Queue', 'submissions', 'Inspect pending and historical member task submissions', 1),
  ('perm_submissions_review', 'submissions.review', 'submissions.review', 'Review & Grade Submissions', 'submissions', 'Approve or reject member task submissions (no self-review)', 1),
  ('perm_clients_view', 'clients.view', 'clients.view', 'View External Clients', 'clients', 'Inspect corporate client accounts and prepaid ledgers', 1),
  ('perm_clients_manage', 'clients.manage', 'clients.manage', 'Manage External Clients', 'clients', 'Verify corporate clients and process audited client account updates', 1),
  ('perm_client_tasks_view', 'client_tasks.view', 'client_tasks.view', 'View Client Task Campaigns', 'client_tasks', 'Inspect submitted external client task campaigns', 1),
  ('perm_client_tasks_approve', 'client_tasks.approve', 'client_tasks.approve', 'Approve Client Task Campaigns', 'client_tasks', 'Approve, reject, request corrections, or suspend client tasks', 1),
  ('perm_referrals_view', 'referrals.view', 'referrals.view', 'View Referral Programme', 'referrals', 'Inspect referral campaigns, marketing budget, and commission records', 1),
  ('perm_referrals_manage', 'referrals.manage', 'referrals.manage', 'Manage Referral Programme', 'referrals', 'Configure referral rules, allocate marketing budget, and approve bonuses', 1),
  ('perm_directory_view', 'directory.view', 'directory.view', 'View Business Directory', 'directory', 'Inspect DRC/Kinshasa business directory records and provenance', 1),
  ('perm_directory_manage', 'directory.manage', 'directory.manage', 'Manage Business Directory', 'directory', 'Create, verify, flag, and import business directory entries', 1),
  ('perm_fraud_view', 'fraud.view', 'fraud.view', 'View Fraud Flags', 'fraud', 'View automated and manual fraud alerts', 1),
  ('perm_fraud_investigate', 'fraud.investigate', 'fraud.investigate', 'Investigate Fraud Cases', 'fraud', 'Investigate, resolve, or dismiss fraud alerts', 1),
  ('perm_disputes_view', 'disputes.view', 'disputes.view', 'View Disputes', 'disputes', 'View member submission and payment disputes', 1),
  ('perm_disputes_manage', 'disputes.manage', 'disputes.manage', 'Resolve Disputes', 'disputes', 'Review, resolve, or reject member disputes', 1),
  ('perm_system_settings', 'system.settings', 'system.settings', 'Manage System Settings', 'system', 'View and modify platform system configuration settings', 1),
  ('perm_system_tests_run', 'system.tests_run', 'system.tests_run', 'Execute Verification Suite', 'system', 'Execute automated platform verification suite', 1),
  ('perm_audit_logs_view', 'audit_logs.view', 'audit_logs.view', 'View Audit Logs', 'audit_logs', 'Inspect system, financial, and RBAC administrative audit trails', 1),
  ('perm_member_dashboard', 'member.dashboard', 'member.dashboard', 'Member Dashboard Access', 'member', 'Access personal member dashboard', 1),
  ('perm_member_tasks', 'member.tasks', 'member.tasks', 'Member Task Workspace', 'member', 'Claim and submit personal marketplace tasks', 1),
  ('perm_member_wallet', 'member.wallet', 'member.wallet', 'Member Personal Wallet', 'member', 'View own wallet balance, history, and request withdrawals', 1),
  ('perm_member_membership', 'member.membership', 'member.membership', 'Member Subscriptions', 'member', 'View and purchase personal membership subscriptions', 1),
  ('perm_member_referrals', 'member.referrals', 'member.referrals', 'Member Personal Referrals', 'member', 'View personal referral code and commission summary', 1),
  ('perm_member_kyc', 'member.kyc', 'member.kyc', 'Member Personal KYC', 'member', 'Submit personal identity verification documents', 1),
  ('perm_member_disputes', 'member.disputes', 'member.disputes', 'Member Personal Disputes', 'member', 'Submit and track own disputes', 1),
  ('perm_client_funding_self', 'client.funding', 'client.funding', 'Client Funding Account', 'client', 'Initiate prepaid deposits and inspect own client funding ledger', 1),
  ('perm_client_tasks_self', 'client.tasks', 'client.tasks', 'Client Task Campaigns', 'client', 'Create and submit own client task campaigns', 1);

-- 9. Seed Least-Privilege Role-to-Permission Mappings (idempotent, never elevates ROLE_DEMO_ADMIN)
INSERT IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
SELECT CONCAT('rp_ROLE_SUPER_ADMIN_', p.id), 'ROLE_SUPER_ADMIN', p.id, 'SYSTEM_V16'
FROM permissions p;

INSERT IGNORE INTO role_permissions (id, role_id, permission_id, granted_by) VALUES
  ('rp_ROLE_ADMIN_perm_dashboard_view', 'ROLE_ADMIN', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_users_view', 'ROLE_ADMIN', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_users_create', 'ROLE_ADMIN', 'perm_users_create', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_users_update', 'ROLE_ADMIN', 'perm_users_update', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_users_suspend', 'ROLE_ADMIN', 'perm_users_suspend', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_memberships_view', 'ROLE_ADMIN', 'perm_memberships_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_memberships_manage', 'ROLE_ADMIN', 'perm_memberships_manage', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_kyc_view', 'ROLE_ADMIN', 'perm_kyc_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_tasks_view', 'ROLE_ADMIN', 'perm_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_tasks_create', 'ROLE_ADMIN', 'perm_tasks_create', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_tasks_manage', 'ROLE_ADMIN', 'perm_tasks_manage', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_submissions_view', 'ROLE_ADMIN', 'perm_submissions_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_submissions_review', 'ROLE_ADMIN', 'perm_submissions_review', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_clients_view', 'ROLE_ADMIN', 'perm_clients_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_client_tasks_view', 'ROLE_ADMIN', 'perm_client_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_directory_view', 'ROLE_ADMIN', 'perm_directory_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_directory_manage', 'ROLE_ADMIN', 'perm_directory_manage', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_referrals_view', 'ROLE_ADMIN', 'perm_referrals_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_disputes_view', 'ROLE_ADMIN', 'perm_disputes_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_reports_view', 'ROLE_ADMIN', 'perm_reports_view', 'SYSTEM_V16'),
  ('rp_ROLE_ADMIN_perm_audit_logs_view', 'ROLE_ADMIN', 'perm_audit_logs_view', 'SYSTEM_V16'),

  ('rp_ROLE_FINANCE_ADMIN_perm_dashboard_view', 'ROLE_FINANCE_ADMIN', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_users_view', 'ROLE_FINANCE_ADMIN', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_memberships_view', 'ROLE_FINANCE_ADMIN', 'perm_memberships_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_view', 'ROLE_FINANCE_ADMIN', 'perm_wallets_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_credit', 'ROLE_FINANCE_ADMIN', 'perm_wallets_credit', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_debit', 'ROLE_FINANCE_ADMIN', 'perm_wallets_debit', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_freeze', 'ROLE_FINANCE_ADMIN', 'perm_wallets_freeze', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_unfreeze', 'ROLE_FINANCE_ADMIN', 'perm_wallets_unfreeze', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_wallets_approve', 'ROLE_FINANCE_ADMIN', 'perm_wallets_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_finance_view', 'ROLE_FINANCE_ADMIN', 'perm_finance_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_finance_reconcile', 'ROLE_FINANCE_ADMIN', 'perm_finance_reconcile', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_funding_view', 'ROLE_FINANCE_ADMIN', 'perm_funding_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_funding_manage', 'ROLE_FINANCE_ADMIN', 'perm_funding_manage', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_funding_verify', 'ROLE_FINANCE_ADMIN', 'perm_funding_verify', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_funding_approve', 'ROLE_FINANCE_ADMIN', 'perm_funding_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_payouts_view', 'ROLE_FINANCE_ADMIN', 'perm_payouts_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_payouts_prepare', 'ROLE_FINANCE_ADMIN', 'perm_payouts_prepare', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_payouts_approve', 'ROLE_FINANCE_ADMIN', 'perm_payouts_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_payouts_reject', 'ROLE_FINANCE_ADMIN', 'perm_payouts_reject', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_payouts_execute', 'ROLE_FINANCE_ADMIN', 'perm_payouts_execute', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_clients_view', 'ROLE_FINANCE_ADMIN', 'perm_clients_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_clients_manage', 'ROLE_FINANCE_ADMIN', 'perm_clients_manage', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_client_tasks_view', 'ROLE_FINANCE_ADMIN', 'perm_client_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_client_tasks_approve', 'ROLE_FINANCE_ADMIN', 'perm_client_tasks_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_referrals_view', 'ROLE_FINANCE_ADMIN', 'perm_referrals_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_referrals_manage', 'ROLE_FINANCE_ADMIN', 'perm_referrals_manage', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_reports_view', 'ROLE_FINANCE_ADMIN', 'perm_reports_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_reports_export', 'ROLE_FINANCE_ADMIN', 'perm_reports_export', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_ADMIN_perm_audit_logs_view', 'ROLE_FINANCE_ADMIN', 'perm_audit_logs_view', 'SYSTEM_V16'),

  ('rp_ROLE_FINANCE_MANAGER_perm_dashboard_view', 'ROLE_FINANCE_MANAGER', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_users_view', 'ROLE_FINANCE_MANAGER', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_view', 'ROLE_FINANCE_MANAGER', 'perm_wallets_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_credit', 'ROLE_FINANCE_MANAGER', 'perm_wallets_credit', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_debit', 'ROLE_FINANCE_MANAGER', 'perm_wallets_debit', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_freeze', 'ROLE_FINANCE_MANAGER', 'perm_wallets_freeze', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_unfreeze', 'ROLE_FINANCE_MANAGER', 'perm_wallets_unfreeze', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_wallets_approve', 'ROLE_FINANCE_MANAGER', 'perm_wallets_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_finance_view', 'ROLE_FINANCE_MANAGER', 'perm_finance_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_finance_reconcile', 'ROLE_FINANCE_MANAGER', 'perm_finance_reconcile', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_funding_view', 'ROLE_FINANCE_MANAGER', 'perm_funding_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_funding_manage', 'ROLE_FINANCE_MANAGER', 'perm_funding_manage', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_funding_verify', 'ROLE_FINANCE_MANAGER', 'perm_funding_verify', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_funding_approve', 'ROLE_FINANCE_MANAGER', 'perm_funding_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_payouts_view', 'ROLE_FINANCE_MANAGER', 'perm_payouts_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_payouts_prepare', 'ROLE_FINANCE_MANAGER', 'perm_payouts_prepare', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_payouts_approve', 'ROLE_FINANCE_MANAGER', 'perm_payouts_approve', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_payouts_reject', 'ROLE_FINANCE_MANAGER', 'perm_payouts_reject', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_payouts_execute', 'ROLE_FINANCE_MANAGER', 'perm_payouts_execute', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_clients_view', 'ROLE_FINANCE_MANAGER', 'perm_clients_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_referrals_view', 'ROLE_FINANCE_MANAGER', 'perm_referrals_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_reports_view', 'ROLE_FINANCE_MANAGER', 'perm_reports_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_reports_export', 'ROLE_FINANCE_MANAGER', 'perm_reports_export', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_MANAGER_perm_audit_logs_view', 'ROLE_FINANCE_MANAGER', 'perm_audit_logs_view', 'SYSTEM_V16'),

  ('rp_ROLE_FINANCE_OFFICER_perm_dashboard_view', 'ROLE_FINANCE_OFFICER', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_wallets_view', 'ROLE_FINANCE_OFFICER', 'perm_wallets_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_finance_view', 'ROLE_FINANCE_OFFICER', 'perm_finance_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_finance_reconcile', 'ROLE_FINANCE_OFFICER', 'perm_finance_reconcile', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_funding_view', 'ROLE_FINANCE_OFFICER', 'perm_funding_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_payouts_view', 'ROLE_FINANCE_OFFICER', 'perm_payouts_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_payouts_prepare', 'ROLE_FINANCE_OFFICER', 'perm_payouts_prepare', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_reports_view', 'ROLE_FINANCE_OFFICER', 'perm_reports_view', 'SYSTEM_V16'),
  ('rp_ROLE_FINANCE_OFFICER_perm_reports_export', 'ROLE_FINANCE_OFFICER', 'perm_reports_export', 'SYSTEM_V16'),

  ('rp_ROLE_OPERATIONS_MANAGER_perm_dashboard_view', 'ROLE_OPERATIONS_MANAGER', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_users_view', 'ROLE_OPERATIONS_MANAGER', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_tasks_view', 'ROLE_OPERATIONS_MANAGER', 'perm_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_tasks_create', 'ROLE_OPERATIONS_MANAGER', 'perm_tasks_create', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_tasks_manage', 'ROLE_OPERATIONS_MANAGER', 'perm_tasks_manage', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_submissions_view', 'ROLE_OPERATIONS_MANAGER', 'perm_submissions_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_submissions_review', 'ROLE_OPERATIONS_MANAGER', 'perm_submissions_review', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_clients_view', 'ROLE_OPERATIONS_MANAGER', 'perm_clients_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_clients_manage', 'ROLE_OPERATIONS_MANAGER', 'perm_clients_manage', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_client_tasks_view', 'ROLE_OPERATIONS_MANAGER', 'perm_client_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_client_tasks_approve', 'ROLE_OPERATIONS_MANAGER', 'perm_client_tasks_approve', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_directory_view', 'ROLE_OPERATIONS_MANAGER', 'perm_directory_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_directory_manage', 'ROLE_OPERATIONS_MANAGER', 'perm_directory_manage', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_memberships_view', 'ROLE_OPERATIONS_MANAGER', 'perm_memberships_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_referrals_view', 'ROLE_OPERATIONS_MANAGER', 'perm_referrals_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_disputes_view', 'ROLE_OPERATIONS_MANAGER', 'perm_disputes_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_disputes_manage', 'ROLE_OPERATIONS_MANAGER', 'perm_disputes_manage', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_MANAGER_perm_reports_view', 'ROLE_OPERATIONS_MANAGER', 'perm_reports_view', 'SYSTEM_V16'),

  ('rp_ROLE_OPERATIONS_OFFICER_perm_dashboard_view', 'ROLE_OPERATIONS_OFFICER', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_tasks_view', 'ROLE_OPERATIONS_OFFICER', 'perm_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_tasks_create', 'ROLE_OPERATIONS_OFFICER', 'perm_tasks_create', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_tasks_manage', 'ROLE_OPERATIONS_OFFICER', 'perm_tasks_manage', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_submissions_view', 'ROLE_OPERATIONS_OFFICER', 'perm_submissions_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_submissions_review', 'ROLE_OPERATIONS_OFFICER', 'perm_submissions_review', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_clients_view', 'ROLE_OPERATIONS_OFFICER', 'perm_clients_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_client_tasks_view', 'ROLE_OPERATIONS_OFFICER', 'perm_client_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_directory_view', 'ROLE_OPERATIONS_OFFICER', 'perm_directory_view', 'SYSTEM_V16'),
  ('rp_ROLE_OPERATIONS_OFFICER_perm_directory_manage', 'ROLE_OPERATIONS_OFFICER', 'perm_directory_manage', 'SYSTEM_V16'),

  ('rp_ROLE_REVIEWER_perm_submissions_view', 'ROLE_REVIEWER', 'perm_submissions_view', 'SYSTEM_V16'),
  ('rp_ROLE_REVIEWER_perm_submissions_review', 'ROLE_REVIEWER', 'perm_submissions_review', 'SYSTEM_V16'),
  ('rp_ROLE_REVIEWER_perm_tasks_view', 'ROLE_REVIEWER', 'perm_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_REVIEWER_perm_disputes_view', 'ROLE_REVIEWER', 'perm_disputes_view', 'SYSTEM_V16'),

  ('rp_ROLE_COMPLIANCE_OFFICER_perm_dashboard_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_users_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_kyc_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_kyc_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_kyc_review', 'ROLE_COMPLIANCE_OFFICER', 'perm_kyc_review', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_fraud_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_fraud_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_fraud_investigate', 'ROLE_COMPLIANCE_OFFICER', 'perm_fraud_investigate', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_disputes_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_disputes_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_disputes_manage', 'ROLE_COMPLIANCE_OFFICER', 'perm_disputes_manage', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_audit_logs_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_audit_logs_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_reports_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_reports_view', 'SYSTEM_V16'),
  ('rp_ROLE_COMPLIANCE_OFFICER_perm_directory_view', 'ROLE_COMPLIANCE_OFFICER', 'perm_directory_view', 'SYSTEM_V16'),

  ('rp_ROLE_CUSTOMER_SUPPORT_perm_dashboard_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_dashboard_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_users_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_users_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_memberships_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_memberships_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_kyc_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_kyc_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_disputes_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_disputes_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_disputes_manage', 'ROLE_CUSTOMER_SUPPORT', 'perm_disputes_manage', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_referrals_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_referrals_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_tasks_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_tasks_view', 'SYSTEM_V16'),
  ('rp_ROLE_CUSTOMER_SUPPORT_perm_directory_view', 'ROLE_CUSTOMER_SUPPORT', 'perm_directory_view', 'SYSTEM_V16'),

  ('rp_ROLE_DEMO_ADMIN_perm_demo_sandbox', 'ROLE_DEMO_ADMIN', 'perm_demo_sandbox', 'SYSTEM_V16'),

  ('rp_ROLE_MEMBER_perm_member_dashboard', 'ROLE_MEMBER', 'perm_member_dashboard', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_tasks', 'ROLE_MEMBER', 'perm_member_tasks', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_wallet', 'ROLE_MEMBER', 'perm_member_wallet', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_membership', 'ROLE_MEMBER', 'perm_member_membership', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_referrals', 'ROLE_MEMBER', 'perm_member_referrals', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_kyc', 'ROLE_MEMBER', 'perm_member_kyc', 'SYSTEM_V16'),
  ('rp_ROLE_MEMBER_perm_member_disputes', 'ROLE_MEMBER', 'perm_member_disputes', 'SYSTEM_V16'),

  ('rp_ROLE_CLIENT_perm_client_funding_self', 'ROLE_CLIENT', 'perm_client_funding_self', 'SYSTEM_V16'),
  ('rp_ROLE_CLIENT_perm_client_tasks_self', 'ROLE_CLIENT', 'perm_client_tasks_self', 'SYSTEM_V16'),
  ('rp_ROLE_CLIENT_perm_member_referrals', 'ROLE_CLIENT', 'perm_member_referrals', 'SYSTEM_V16');

-- 10. Record Migration Version V16 idempotently
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.07.25_v16_database_driven_rbac_and_audit', 'v16_database_driven_rbac_and_audit_logs');
