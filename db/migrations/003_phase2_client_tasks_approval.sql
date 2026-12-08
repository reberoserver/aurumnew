-- ============================================================================
-- AURUM PLATFORM — PHASE 2 ADDITIVE MIGRATION (CLIENT TASKS & ADMIN APPROVAL)
-- Version: 2026.03.22_v3_phase2_client_tasks
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing users, passwords, wallets, payments, or company task data.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend existing `tasks` table to support dual-source funding (COMPANY vs CLIENT)
--    Make `funding_source_id` nullable so CLIENT tasks do not link `company_funds`.
ALTER TABLE tasks
  MODIFY COLUMN funding_source_id VARCHAR(64) NULL;

ALTER TABLE tasks
  MODIFY COLUMN status ENUM(
    'DRAFT',
    'FUNDED',
    'PENDING_APPROVAL',
    'APPROVED',
    'PUBLISHED',
    'IN_PROGRESS',
    'PAUSED',
    'CLOSED',
    'COMPLETED',
    'REJECTED',
    'CHANGES_REQUESTED',
    'CANCELLED',
    'SUSPENDED',
    'EXPIRED'
  ) NOT NULL DEFAULT 'DRAFT';

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY' AFTER category_id;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS client_id VARCHAR(64) NULL AFTER funding_source_id;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS funding_account_id VARCHAR(64) NULL AFTER client_id;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS country_eligibility VARCHAR(150) NOT NULL DEFAULT 'Rwanda' AFTER required_qualifications;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS attachments_json JSON NULL AFTER evidence_requirements;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS total_budget BIGINT NOT NULL DEFAULT 0 AFTER max_assignments;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS funding_status ENUM(
    'UNFUNDED',
    'RESERVED',
    'PARTIALLY_SPENT',
    'FULLY_SPENT',
    'RELEASED',
    'REFUNDED'
  ) NOT NULL DEFAULT 'UNFUNDED' AFTER total_budget;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS approval_status ENUM(
    'DRAFT',
    'PENDING_APPROVAL',
    'APPROVED',
    'REJECTED',
    'CHANGES_REQUESTED',
    'SUSPENDED'
  ) NOT NULL DEFAULT 'DRAFT' AFTER funding_status;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS submitted_for_approval_at TIMESTAMP NULL DEFAULT NULL AFTER status;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS approved_by VARCHAR(64) NULL AFTER submitted_for_approval_at;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP NULL DEFAULT NULL AFTER approved_by;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(64) NULL AFTER approved_at;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP NULL DEFAULT NULL AFTER rejected_by;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL AFTER rejected_at;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS review_notes TEXT NULL AFTER rejection_reason;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS submission_deadline TIMESTAMP NULL DEFAULT NULL AFTER deadline_hours;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP NULL DEFAULT NULL AFTER published_at;

ALTER TABLE tasks
  ADD INDEX IF NOT EXISTS idx_tasks_source_status (funding_source_type, status);

ALTER TABLE tasks
  ADD INDEX IF NOT EXISTS idx_tasks_client_status (client_id, status);

ALTER TABLE tasks
  ADD INDEX IF NOT EXISTS idx_tasks_approval_status (approval_status, funding_status);

ALTER TABLE tasks
  ADD FOREIGN KEY IF NOT EXISTS fk_tasks_client (client_id) REFERENCES external_clients(id);

ALTER TABLE tasks
  ADD FOREIGN KEY IF NOT EXISTS fk_tasks_funding_account (funding_account_id) REFERENCES client_funding_accounts(id);

-- 2. Extend existing `task_budgets` table for dual-source tracking & budget releases
ALTER TABLE task_budgets
  MODIFY COLUMN total_allocated BIGINT NOT NULL;

ALTER TABLE task_budgets
  MODIFY COLUMN committed_amount BIGINT DEFAULT 0;

ALTER TABLE task_budgets
  MODIFY COLUMN disbursed_amount BIGINT DEFAULT 0;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY' AFTER task_id;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS client_id VARCHAR(64) NULL AFTER funding_source_type;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS funding_account_id VARCHAR(64) NULL AFTER client_id;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS reserved_amount BIGINT NOT NULL DEFAULT 0 AFTER total_allocated;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS released_amount BIGINT NOT NULL DEFAULT 0 AFTER disbursed_amount;

ALTER TABLE task_budgets
  ADD COLUMN IF NOT EXISTS refunded_amount BIGINT NOT NULL DEFAULT 0 AFTER released_amount;

ALTER TABLE task_budgets
  ADD INDEX IF NOT EXISTS idx_tb_client (client_id);

-- 3. Make `reward_approvals.funding_source_id` nullable for dual-source compatibility
ALTER TABLE reward_approvals
  MODIFY COLUMN funding_source_id VARCHAR(64) NULL;

ALTER TABLE reward_approvals
  ADD COLUMN IF NOT EXISTS funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY' AFTER funding_source_id;

ALTER TABLE reward_approvals
  ADD COLUMN IF NOT EXISTS client_id VARCHAR(64) NULL AFTER funding_source_type;

-- 3b. Extend `task_assignments.status` ENUM to include COMPLETED for Phase 2 QA payouts
ALTER TABLE task_assignments
  MODIFY COLUMN status ENUM(
    'ASSIGNED',
    'IN_PROGRESS',
    'SUBMITTED',
    'COMPLETED',
    'EXPIRED',
    'CANCELLED'
  ) DEFAULT 'ASSIGNED';

-- 4. Create `task_approval_events` audit trail for client task submission & admin governance
CREATE TABLE IF NOT EXISTS task_approval_events (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NULL,
  actor_role VARCHAR(50) NULL,
  event_type VARCHAR(60) NOT NULL,
  previous_status VARCHAR(40) NULL,
  new_status VARCHAR(40) NOT NULL,
  notes TEXT NULL,
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  INDEX idx_tae_task_created (task_id, created_at),
  INDEX idx_tae_event_type (event_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Phase 2 RBAC permissions (idempotent)
INSERT IGNORE INTO permissions (id, code, module, description)
VALUES
  ('perm_client_tasks', 'client:tasks', 'clients', 'Create draft client tasks, allocate prepaid budgets, and submit tasks for admin approval'),
  ('perm_admin_client_tasks', 'admin:client_tasks', 'clients', 'Approve, publish, reject, request corrections on, or suspend external client tasks');

INSERT IGNORE INTO role_permissions (role_id, permission_id)
VALUES
  ('ROLE_CLIENT', 'perm_client_tasks'),
  ('ROLE_SUPER_ADMIN', 'perm_admin_client_tasks'),
  ('ROLE_FINANCE_ADMIN', 'perm_admin_client_tasks');
