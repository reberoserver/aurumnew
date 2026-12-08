export interface RbacRoleSeed {
  id: string;
  roleCode: string;
  name: string;
  description: string;
  isSystemRole: boolean;
  isActive: boolean;
}

export interface RbacPermissionSeed {
  id: string;
  code: string;
  name: string;
  module: string;
  description: string;
}

export interface RbacDepartmentSeed {
  id: string;
  code: string;
  name: string;
  nameFr: string;
  nameEn: string;
  nameLn: string;
  description: string;
  descriptionFr: string;
  descriptionEn: string;
  isSystem: boolean;
  isActive: boolean;
}

export const RBAC_DEFAULT_DEPARTMENTS: RbacDepartmentSeed[] = [
  {
    id: 'DEPT_EXEC',
    code: 'EXECUTIVE_MANAGEMENT',
    name: 'Executive Management',
    nameFr: 'Direction Générale',
    nameEn: 'Executive Management',
    nameLn: 'Boyangeli Monene',
    description: 'Executive platform governance, strategic reporting, and cross-department oversight',
    descriptionFr: 'Gouvernance exécutive de la plateforme, synthèses stratégiques et supervision transversale',
    descriptionEn: 'Executive platform governance, strategic reporting, and cross-department oversight',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_ADMIN',
    code: 'ADMINISTRATION',
    name: 'Administration',
    nameFr: 'Administration Générale',
    nameEn: 'Administration',
    nameLn: 'Boyangeli ya Misala',
    description: 'Staff onboarding, identity lifecycle, system settings, and RBAC coordination',
    descriptionFr: 'Gestion du personnel, cycle de vie des comptes, paramètres système et coordination RBAC',
    descriptionEn: 'Staff onboarding, identity lifecycle, system settings, and RBAC coordination',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_FINANCE',
    code: 'FINANCE_TREASURY',
    name: 'Finance and Treasury',
    nameFr: 'Finance et Trésorerie',
    nameEn: 'Finance and Treasury',
    nameLn: 'Mbongo mpe Trésorerie',
    description: 'Wallet custody oversight, company funding reserves, reconciliation, and Friday payouts',
    descriptionFr: 'Supervision des portefeuilles, réserves d\'entreprise, rapprochements et paiements du vendredi',
    descriptionEn: 'Wallet custody oversight, company funding reserves, reconciliation, and Friday payouts',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_OPS',
    code: 'OPERATIONS',
    name: 'Operations',
    nameFr: 'Opérations',
    nameEn: 'Operations',
    nameLn: 'Misala ya Mokolo na Mokolo',
    description: 'Day-to-day operational coordination, QA review workflows, and client execution',
    descriptionFr: 'Coordination opérationnelle quotidienne, flux de contrôle qualité QA et suivi d\'exécution',
    descriptionEn: 'Day-to-day operational coordination, QA review workflows, and client execution',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_MARKETPLACE',
    code: 'MARKETPLACE',
    name: 'Marketplace',
    nameFr: 'Place de Marché',
    nameEn: 'Marketplace',
    nameLn: 'Zando ya Misala',
    description: 'Task campaigns, external business clients, directory verification, and worker quality',
    descriptionFr: 'Campagnes de missions, clients entreprises, vérification annuaire et qualité des contributeurs',
    descriptionEn: 'Task campaigns, external business clients, directory verification, and worker quality',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_COMPLIANCE',
    code: 'COMPLIANCE_RISK',
    name: 'Compliance and Risk',
    nameFr: 'Conformité et Risques',
    nameEn: 'Compliance and Risk',
    nameLn: 'Mibeko mpe Botali Bokosi',
    description: 'KYC verification, fraud monitoring, investigations, disputes, and regulatory audit',
    descriptionFr: 'Vérification KYC, surveillance anti-fraude, enquêtes, litiges et piste d\'audit réglementaire',
    descriptionEn: 'KYC verification, fraud monitoring, investigations, disputes, and regulatory audit',
    isSystem: true,
    isActive: true,
  },
  {
    id: 'DEPT_SUPPORT',
    code: 'CUSTOMER_SUPPORT',
    name: 'Customer Support',
    nameFr: 'Support Client',
    nameEn: 'Customer Support',
    nameLn: 'Lisalisi ya Basali',
    description: 'Member assistance, subscription support, KYC guidance, and dispute intake',
    descriptionFr: 'Assistance aux membres, suivi des abonnements, accompagnement KYC et prise en charge des litiges',
    descriptionEn: 'Member assistance, subscription support, KYC guidance, and dispute intake',
    isSystem: true,
    isActive: true,
  },
];

export const RBAC_SYSTEM_ROLES: RbacRoleSeed[] = [
  {
    id: 'ROLE_SUPER_ADMIN',
    roleCode: 'SUPER_ADMIN',
    name: 'Super Administrator',
    description: 'Full system governance, security, RBAC management, configuration, and platform oversight',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_ADMIN',
    roleCode: 'ADMIN',
    name: 'Platform Administrator',
    description: 'General executive, member, membership, marketplace, and operational administration without unrestricted financial controls',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_FINANCE_ADMIN',
    roleCode: 'FINANCE_ADMIN',
    name: 'Finance Administrator',
    description: 'Treasury, wallet oversight, company funding, payment batch reconciliation, and Friday payout controls',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_FINANCE_MANAGER',
    roleCode: 'FINANCE_MANAGER',
    name: 'Finance Manager',
    description: 'Senior treasury supervision, wallet operations, funding approvals, reconciliation, and payout review',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_FINANCE_OFFICER',
    roleCode: 'FINANCE_OFFICER',
    name: 'Finance Officer',
    description: 'Read-only wallet & funding inspection, financial reconciliation preparation, payout preparation, and reporting',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_OPERATIONS_MANAGER',
    roleCode: 'OPERATIONS_MANAGER',
    name: 'Operations Manager',
    description: 'Marketplace operations, tasks, QA submissions, client task approvals, directory governance, and dispute management',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_OPERATIONS_OFFICER',
    roleCode: 'OPERATIONS_OFFICER',
    name: 'Operations Officer',
    description: 'Day-to-day marketplace task setup, submission review, client directory updates without financial permissions',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_REVIEWER',
    roleCode: 'REVIEWER',
    name: 'Task Quality Reviewer',
    description: 'Submission inspection, verification of evidence, and QA approval decisions',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_COMPLIANCE_OFFICER',
    roleCode: 'COMPLIANCE_OFFICER',
    name: 'Compliance Officer',
    description: 'KYC verification, fraud monitoring, risk investigations, disputes, and audit log inspection',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_CUSTOMER_SUPPORT',
    roleCode: 'CUSTOMER_SUPPORT',
    name: 'Customer Support',
    description: 'Restricted user profile viewing, membership status support, KYC status inspection, and dispute support',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_MEMBER',
    roleCode: 'MEMBER',
    name: 'Platform Member',
    description: 'Standard platform subscriber with access to own dashboard, tasks, wallet, memberships, KYC, referrals, and disputes',
    isSystemRole: true,
    isActive: true,
  },
  {
    id: 'ROLE_CLIENT',
    roleCode: 'CLIENT',
    name: 'External Client',
    description: 'Business client account with prepaid task funding ledger and campaign management access',
    isSystemRole: true,
    isActive: true,
  },
];

export const RBAC_GRANULAR_PERMISSIONS: RbacPermissionSeed[] = [
  // Executive & Reports
  { id: 'perm_dashboard_view', code: 'dashboard.view', name: 'View Executive Dashboard', module: 'dashboard', description: 'View administrative executive overview and operational summary metrics' },
  { id: 'perm_reports_view', code: 'reports.view', name: 'View Analytics & Reports', module: 'reports', description: 'View platform analytics, cohort retention, and performance reports' },
  { id: 'perm_reports_export', code: 'reports.export', name: 'Export Ledgers & Reports', module: 'reports', description: 'Export financial ledger statements and operational reports in CSV/JSON' },

  // Users & KYC & Memberships
  { id: 'perm_users_view', code: 'users.view', name: 'View Users & Members', module: 'users', description: 'Inspect user accounts, profiles, and membership statuses' },
  { id: 'perm_users_create', code: 'users.create', name: 'Create User / Staff Accounts', module: 'users', description: 'Create new administrative or member accounts with validated roles' },
  { id: 'perm_users_create_member', code: 'users.create_member', name: 'Create Member Accounts', module: 'users', description: 'Create standard member accounts with baseline wallet profile' },
  { id: 'perm_users_create_staff', code: 'users.create_staff', name: 'Create Operational Staff Accounts', module: 'users', description: 'Create non-financial staff accounts with permitted roles and department' },
  { id: 'perm_users_create_client', code: 'users.create_client', name: 'Create Business Client Accounts', module: 'users', description: 'Create external business client accounts with zero-balance funding account' },
  { id: 'perm_users_create_admin', code: 'users.create_admin', name: 'Create Administrator Accounts', module: 'users', description: 'Create privileged platform administrator accounts' },
  { id: 'perm_users_update', code: 'users.update', name: 'Update User Profiles', module: 'users', description: 'Edit user profile attributes and administrative metadata' },
  { id: 'perm_users_suspend', code: 'users.suspend', name: 'Suspend / Reactivate Users', module: 'users', description: 'Suspend, reactivate, or update user account status' },
  { id: 'perm_users_delete', code: 'users.delete', name: 'Deactivate / Archive Users', module: 'users', description: 'Deactivate non-financial user accounts' },
  { id: 'perm_memberships_view', code: 'memberships.view', name: 'View Memberships & Plans', module: 'memberships', description: 'Inspect subscription plans and member subscription history' },
  { id: 'perm_memberships_manage', code: 'memberships.manage', name: 'Manage Memberships & Plans', module: 'memberships', description: 'Manage subscription plans and subscriber statuses' },
  { id: 'perm_kyc_view', code: 'kyc.view', name: 'View KYC Submissions', module: 'kyc', description: 'Inspect member identity verification submissions and documents' },
  { id: 'perm_kyc_review', code: 'kyc.review', name: 'Review & Verify KYC', module: 'kyc', description: 'Approve or reject member identity verification submissions' },

  // RBAC, Departments & Governance
  { id: 'perm_roles_view', code: 'roles.view', name: 'View Roles', module: 'roles', description: 'View system and custom roles and role-to-user assignments' },
  { id: 'perm_roles_manage', code: 'roles.manage', name: 'Manage Roles & Assignments', module: 'roles', description: 'Create/edit/toggle roles and assign or revoke user roles' },
  { id: 'perm_roles_assign_operational', code: 'roles.assign_operational', name: 'Assign Operational Roles', module: 'roles', description: 'Assign or revoke non-financial operational and QA roles within own permissions' },
  { id: 'perm_roles_assign_financial', code: 'roles.assign_financial', name: 'Assign Financial Roles', module: 'roles', description: 'Assign or revoke financial and treasury roles within own permissions' },
  { id: 'perm_roles_assign_compliance', code: 'roles.assign_compliance', name: 'Assign Compliance Roles', module: 'roles', description: 'Assign or revoke compliance and risk roles within own permissions' },
  { id: 'perm_roles_assign_administrative', code: 'roles.assign_administrative', name: 'Assign Administrative Roles', module: 'roles', description: 'Assign or revoke administrative roles within strict privilege boundaries' },
  { id: 'perm_permissions_view', code: 'permissions.view', name: 'View Permissions & Matrix', module: 'permissions', description: 'View granular permissions catalog and individual user overrides' },
  { id: 'perm_permissions_manage', code: 'permissions.manage', name: 'Manage Permissions & Overrides', module: 'permissions', description: 'Update role permissions and grant/revoke individual ALLOW/DENY overrides' },
  { id: 'perm_departments_view', code: 'departments.view', name: 'View Departments & Roster', module: 'departments', description: 'View organizational departments, managers, and departmental staff rosters' },
  { id: 'perm_departments_manage', code: 'departments.manage', name: 'Manage Departments', module: 'departments', description: 'Create, rename, activate/deactivate departments and designate department managers' },
  { id: 'perm_departments_assign', code: 'departments.assign', name: 'Assign Staff to Departments', module: 'departments', description: 'Assign or update staff department memberships and reporting supervisors' },

  // Wallets & Treasury & Funding & Payouts
  { id: 'perm_wallets_view', code: 'wallets.view', name: 'View Wallets & Transactions', module: 'wallets', description: 'Inspect member wallet balances and transaction ledgers' },
  { id: 'perm_wallets_credit', code: 'wallets.credit', name: 'Credit Member Wallets', module: 'wallets', description: 'Initiate manual wallet credit top-ups subject to dual-control thresholds' },
  { id: 'perm_wallets_debit', code: 'wallets.debit', name: 'Debit / Reverse Member Wallets', module: 'wallets', description: 'Initiate manual wallet debits or compensating reversals' },
  { id: 'perm_wallets_freeze', code: 'wallets.freeze', name: 'Freeze Member Wallets', module: 'wallets', description: 'Place compliance or security holds on member wallets' },
  { id: 'perm_wallets_unfreeze', code: 'wallets.unfreeze', name: 'Unfreeze Member Wallets', module: 'wallets', description: 'Lift wallet holds after verification or clearance' },
  { id: 'perm_wallets_approve', code: 'wallets.approve', name: 'Approve Wallet Adjustments', module: 'wallets', description: 'Approve or reject dual-control wallet adjustments and reversals (SoD enforced)' },

  { id: 'perm_finance_view', code: 'finance.view', name: 'View Treasury & Finance', module: 'finance', description: 'Inspect treasury status, liabilities, and reserve summaries' },
  { id: 'perm_finance_reconcile', code: 'finance.reconcile', name: 'Financial Reconciliation', module: 'finance', description: 'Inspect and run wallet-to-ledger invariant reconciliation checks' },
  { id: 'perm_funding_view', code: 'funding.view', name: 'View Company Funding & Reserves', module: 'funding', description: 'View company funding allocations, reserves, and ledger movements' },
  { id: 'perm_funding_manage', code: 'funding.manage', name: 'Register & Submit Company Funding', module: 'funding', description: 'Create company funding allocations and submit evidence for verification' },
  { id: 'perm_funding_verify', code: 'funding.verify', name: 'Verify Company Funding Evidence', module: 'funding', description: 'Independently verify evidence for company funding allocations (SoD enforced)' },
  { id: 'perm_funding_approve', code: 'funding.approve', name: 'Approve Company Funding Activation', module: 'funding', description: 'Authorize activation, suspension, or closure of verified funding reserves (SoD enforced)' },

  { id: 'perm_payouts_view', code: 'payouts.view', name: 'View Payouts & Withdrawals', module: 'payouts', description: 'Inspect Friday payout batches and withdrawal request queues' },
  { id: 'perm_payouts_prepare', code: 'payouts.prepare', name: 'Prepare Payout Batches', module: 'payouts', description: 'Generate weekly Thursday/Friday payout settlement batches' },
  { id: 'perm_payouts_approve', code: 'payouts.approve', name: 'Approve Payouts & Withdrawals', module: 'payouts', description: 'Authorize pending payout batches and withdrawal approvals (SoD enforced)' },
  { id: 'perm_payouts_reject', code: 'payouts.reject', name: 'Reject / Cancel Payouts', module: 'payouts', description: 'Reject or cancel pending withdrawal and payout requests' },
  { id: 'perm_payouts_execute', code: 'payouts.execute', name: 'Execute Payout Disbursement', module: 'payouts', description: 'Mark approved withdrawals and payout items as disbursed/settled' },

  // Marketplace & Operations
  { id: 'perm_tasks_view', code: 'tasks.view', name: 'View Marketplace Tasks', module: 'tasks', description: 'View internal marketplace tasks, categories, and budgets' },
  { id: 'perm_tasks_create', code: 'tasks.create', name: 'Create Tasks', module: 'tasks', description: 'Create new marketplace tasks' },
  { id: 'perm_tasks_manage', code: 'tasks.manage', name: 'Manage & Publish Tasks', module: 'tasks', description: 'Publish, update, pause, and close marketplace tasks' },
  { id: 'perm_submissions_view', code: 'submissions.view', name: 'View Submissions Queue', module: 'submissions', description: 'Inspect pending and historical member task submissions' },
  { id: 'perm_submissions_review', code: 'submissions.review', name: 'Review & Grade Submissions', module: 'submissions', description: 'Approve or reject member task submissions (no self-review)' },
  { id: 'perm_clients_view', code: 'clients.view', name: 'View External Clients', module: 'clients', description: 'Inspect corporate client accounts and prepaid ledgers' },
  { id: 'perm_clients_manage', code: 'clients.manage', name: 'Manage External Clients', module: 'clients', description: 'Verify corporate clients and process audited client account updates' },
  { id: 'perm_client_tasks_view', code: 'client_tasks.view', name: 'View Client Task Campaigns', module: 'client_tasks', description: 'Inspect submitted external client task campaigns' },
  { id: 'perm_client_tasks_approve', code: 'client_tasks.approve', name: 'Approve Client Task Campaigns', module: 'client_tasks', description: 'Approve, reject, request corrections, or suspend client tasks' },
  { id: 'perm_referrals_view', code: 'referrals.view', name: 'View Referral Programme', module: 'referrals', description: 'Inspect referral campaigns, marketing budget, and commission records' },
  { id: 'perm_referrals_manage', code: 'referrals.manage', name: 'Manage Referral Programme', module: 'referrals', description: 'Configure referral rules, allocate marketing budget, and approve bonuses' },
  { id: 'perm_directory_view', code: 'directory.view', name: 'View Business Directory', module: 'directory', description: 'Inspect DRC/Kinshasa business directory records and provenance' },
  { id: 'perm_directory_manage', code: 'directory.manage', name: 'Manage Business Directory', module: 'directory', description: 'Create, verify, flag, and import business directory entries' },

  // Risk & Compliance & System
  { id: 'perm_fraud_view', code: 'fraud.view', name: 'View Fraud Flags', module: 'fraud', description: 'View automated and manual fraud alerts' },
  { id: 'perm_fraud_investigate', code: 'fraud.investigate', name: 'Investigate Fraud Cases', module: 'fraud', description: 'Investigate, resolve, or dismiss fraud alerts' },
  { id: 'perm_disputes_view', code: 'disputes.view', name: 'View Disputes', module: 'disputes', description: 'View member submission and payment disputes' },
  { id: 'perm_disputes_manage', code: 'disputes.manage', name: 'Resolve Disputes', module: 'disputes', description: 'Review, resolve, or reject member disputes' },
  { id: 'perm_system_settings', code: 'system.settings', name: 'Manage System Settings', module: 'system', description: 'View and modify platform system configuration settings' },
  { id: 'perm_system_tests_run', code: 'system.tests_run', name: 'Execute Verification Suite', module: 'system', description: 'Execute automated platform verification suite' },
  { id: 'perm_audit_logs_view', code: 'audit_logs.view', name: 'View Audit Logs', module: 'audit_logs', description: 'Inspect system, financial, and RBAC administrative audit trails' },

  // Member & Client Self-Service
  { id: 'perm_member_dashboard', code: 'member.dashboard', name: 'Member Dashboard Access', module: 'member', description: 'Access personal member dashboard' },
  { id: 'perm_member_tasks', code: 'member.tasks', name: 'Member Task Workspace', module: 'member', description: 'Claim and submit personal marketplace tasks' },
  { id: 'perm_member_wallet', code: 'member.wallet', name: 'Member Personal Wallet', module: 'member', description: 'View own wallet balance, history, and request withdrawals' },
  { id: 'perm_member_membership', code: 'member.membership', name: 'Member Subscriptions', module: 'member', description: 'View and purchase personal membership subscriptions' },
  { id: 'perm_member_referrals', code: 'member.referrals', name: 'Member Personal Referrals', module: 'member', description: 'View personal referral code and commission summary' },
  { id: 'perm_member_kyc', code: 'member.kyc', name: 'Member Personal KYC', module: 'member', description: 'Submit personal identity verification documents' },
  { id: 'perm_member_disputes', code: 'member.disputes', name: 'Member Personal Disputes', module: 'member', description: 'Submit and track own disputes' },
  { id: 'perm_client_funding_self', code: 'client.funding', name: 'Client Funding Account', module: 'client', description: 'Initiate prepaid deposits and inspect own client funding ledger' },
  { id: 'perm_client_tasks_self', code: 'client.tasks', name: 'Client Task Campaigns', module: 'client', description: 'Create and submit own client task campaigns' },
];

/**
 * Legacy permission codes that existed prior to V16 and map to canonical granular codes.
 * Expanded only on inherited role_permissions so explicit DENY overrides on canonical codes always win.
 */
export const LEGACY_PERMISSION_ALIASES: Record<string, string[]> = {
  'task:create': ['tasks.view', 'tasks.create'],
  'task:publish': ['tasks.view', 'tasks.manage'],
  'submission:review': ['submissions.view', 'submissions.review'],
  'payout:batch': ['payouts.view', 'payouts.prepare'],
  'payout:approve': ['payouts.view', 'payouts.approve', 'payouts.reject', 'payouts.execute'],
  'wallet:view_all': ['wallets.view', 'finance.view', 'finance.reconcile'],
  'wallet:manage': ['wallets.view', 'wallets.credit', 'wallets.debit', 'wallets.freeze', 'wallets.unfreeze'],
  'wallet:approve': ['wallets.view', 'wallets.approve', 'payouts.approve', 'payouts.reject', 'payouts.execute'],
  'fraud:investigate': ['fraud.view', 'fraud.investigate', 'disputes.view', 'disputes.manage'],
  'system:test_run': ['system.tests_run'],
  'admin:clients': ['clients.view', 'clients.manage'],
  'admin:client_tasks': ['client_tasks.view', 'client_tasks.approve'],
  'referrals:view': ['member.referrals', 'referrals.view'],
  'admin:referrals': ['referrals.view', 'referrals.manage'],
  'company_fund:register': ['funding.view', 'funding.manage'],
  'company_fund:verify': ['funding.view', 'funding.verify'],
  'company_fund:approve': ['funding.view', 'funding.approve'],
  'client:funding': ['client.funding'],
  'client:tasks': ['client.tasks'],
};

const ALL_ADMIN_CODES = RBAC_GRANULAR_PERMISSIONS.map((p) => p.code);

export const RBAC_DEFAULT_ROLE_PERMISSION_MAP: Record<string, string[]> = {
  ROLE_SUPER_ADMIN: [
    ...ALL_ADMIN_CODES,
  ],
  ROLE_ADMIN: [
    'dashboard.view',
    'users.view',
    'users.create',
    'users.create_member',
    'users.create_staff',
    'users.create_client',
    'users.update',
    'users.suspend',
    'roles.view',
    'roles.assign_operational',
    'memberships.view',
    'memberships.manage',
    'kyc.view',
    'tasks.view',
    'tasks.create',
    'tasks.manage',
    'submissions.view',
    'submissions.review',
    'clients.view',
    'client_tasks.view',
    'directory.view',
    'directory.manage',
    'referrals.view',
    'disputes.view',
    'reports.view',
    'audit_logs.view',
    'departments.view',
    'departments.assign',
  ],
  ROLE_FINANCE_ADMIN: [
    'dashboard.view',
    'users.view',
    'memberships.view',
    'wallets.view',
    'wallets.credit',
    'wallets.debit',
    'wallets.freeze',
    'wallets.unfreeze',
    'wallets.approve',
    'finance.view',
    'finance.reconcile',
    'funding.view',
    'funding.manage',
    'funding.verify',
    'funding.approve',
    'payouts.view',
    'payouts.prepare',
    'payouts.approve',
    'payouts.reject',
    'payouts.execute',
    'clients.view',
    'clients.manage',
    'client_tasks.view',
    'client_tasks.approve',
    'referrals.view',
    'referrals.manage',
    'reports.view',
    'reports.export',
    'audit_logs.view',
    'departments.view',
  ],
  ROLE_FINANCE_MANAGER: [
    'dashboard.view',
    'users.view',
    'wallets.view',
    'wallets.credit',
    'wallets.debit',
    'wallets.freeze',
    'wallets.unfreeze',
    'wallets.approve',
    'finance.view',
    'finance.reconcile',
    'funding.view',
    'funding.manage',
    'funding.verify',
    'funding.approve',
    'payouts.view',
    'payouts.prepare',
    'payouts.approve',
    'payouts.reject',
    'payouts.execute',
    'clients.view',
    'referrals.view',
    'reports.view',
    'reports.export',
    'audit_logs.view',
    'departments.view',
  ],
  ROLE_FINANCE_OFFICER: [
    'dashboard.view',
    'wallets.view',
    'finance.view',
    'finance.reconcile',
    'funding.view',
    'payouts.view',
    'payouts.prepare',
    'reports.view',
    'reports.export',
  ],
  ROLE_OPERATIONS_MANAGER: [
    'dashboard.view',
    'users.view',
    'tasks.view',
    'tasks.create',
    'tasks.manage',
    'submissions.view',
    'submissions.review',
    'clients.view',
    'clients.manage',
    'client_tasks.view',
    'client_tasks.approve',
    'directory.view',
    'directory.manage',
    'memberships.view',
    'referrals.view',
    'disputes.view',
    'disputes.manage',
    'reports.view',
    'departments.view',
  ],
  ROLE_OPERATIONS_OFFICER: [
    'dashboard.view',
    'tasks.view',
    'tasks.create',
    'tasks.manage',
    'submissions.view',
    'submissions.review',
    'clients.view',
    'client_tasks.view',
    'directory.view',
    'directory.manage',
  ],
  ROLE_REVIEWER: [
    'submissions.view',
    'submissions.review',
    'tasks.view',
    'disputes.view',
  ],
  ROLE_COMPLIANCE_OFFICER: [
    'dashboard.view',
    'users.view',
    'kyc.view',
    'kyc.review',
    'fraud.view',
    'fraud.investigate',
    'disputes.view',
    'disputes.manage',
    'audit_logs.view',
    'reports.view',
    'directory.view',
    'departments.view',
  ],
  ROLE_CUSTOMER_SUPPORT: [
    'dashboard.view',
    'users.view',
    'memberships.view',
    'kyc.view',
    'disputes.view',
    'disputes.manage',
    'referrals.view',
    'tasks.view',
    'directory.view',
  ],
  ROLE_MEMBER: [
    'member.dashboard',
    'member.tasks',
    'member.wallet',
    'member.membership',
    'member.referrals',
    'member.kyc',
    'member.disputes',
  ],
  ROLE_CLIENT: [
    'client.funding',
    'client.tasks',
    'member.referrals',
  ],
};

export const ADMIN_ACCESS_CAPABILITY_CODES = new Set<string>([
  'dashboard.view',
  'users.view',
  'users.create',
  'users.create_member',
  'users.create_staff',
  'users.create_client',
  'users.create_admin',
  'users.update',
  'users.suspend',
  'users.delete',
  'roles.view',
  'roles.manage',
  'roles.assign_operational',
  'roles.assign_financial',
  'roles.assign_compliance',
  'roles.assign_administrative',
  'permissions.view',
  'permissions.manage',
  'departments.view',
  'departments.manage',
  'departments.assign',
  'wallets.view',
  'wallets.credit',
  'wallets.debit',
  'wallets.freeze',
  'wallets.unfreeze',
  'wallets.approve',
  'finance.view',
  'finance.reconcile',
  'funding.view',
  'funding.manage',
  'funding.verify',
  'funding.approve',
  'payouts.view',
  'payouts.prepare',
  'payouts.approve',
  'payouts.reject',
  'payouts.execute',
  'tasks.view',
  'tasks.create',
  'tasks.manage',
  'submissions.view',
  'submissions.review',
  'memberships.view',
  'memberships.manage',
  'kyc.view',
  'kyc.review',
  'clients.view',
  'clients.manage',
  'client_tasks.view',
  'client_tasks.approve',
  'referrals.view',
  'referrals.manage',
  'directory.view',
  'directory.manage',
  'disputes.view',
  'disputes.manage',
  'reports.view',
  'reports.export',
  'fraud.view',
  'fraud.investigate',
  'system.settings',
  'system.tests_run',
  'audit_logs.view',
]);

export type AccountType = 'MEMBER' | 'STAFF' | 'CLIENT' | 'ADMINISTRATOR';
export type RoleCategory = 'OPERATIONAL' | 'FINANCIAL' | 'COMPLIANCE' | 'ADMINISTRATIVE' | 'STANDARD';

const FINANCIAL_ROLE_IDS = new Set([
  'ROLE_FINANCE_ADMIN',
  'ROLE_FINANCE_MANAGER',
  'ROLE_FINANCE_OFFICER',
]);

const COMPLIANCE_ROLE_IDS = new Set([
  'ROLE_COMPLIANCE_OFFICER',
]);

const ADMINISTRATIVE_ROLE_IDS = new Set([
  'ROLE_SUPER_ADMIN',
  'ROLE_ADMIN',
]);

const STANDARD_ROLE_IDS = new Set([
  'ROLE_MEMBER',
  'ROLE_CLIENT',
]);

export function getRoleCategory(roleId: string, rolePermissionCodes: string[] = []): RoleCategory {
  if (ADMINISTRATIVE_ROLE_IDS.has(roleId)) return 'ADMINISTRATIVE';
  if (FINANCIAL_ROLE_IDS.has(roleId)) return 'FINANCIAL';
  if (COMPLIANCE_ROLE_IDS.has(roleId)) return 'COMPLIANCE';
  if (STANDARD_ROLE_IDS.has(roleId)) return 'STANDARD';

  // For custom roles, inspect attached permissions to prevent bypassing financial/compliance/admin governance
  const perms = new Set(rolePermissionCodes);
  if (
    perms.has('roles.manage') ||
    perms.has('permissions.manage') ||
    perms.has('system.settings') ||
    perms.has('users.create_admin') ||
    perms.has('roles.assign_administrative')
  ) {
    return 'ADMINISTRATIVE';
  }
  if (
    Array.from(perms).some(
      (p) =>
        p.startsWith('wallets.') ||
        p.startsWith('finance.') ||
        p.startsWith('funding.') ||
        p.startsWith('payouts.')
    )
  ) {
    return 'FINANCIAL';
  }
  if (
    Array.from(perms).some(
      (p) => p.startsWith('kyc.') || p.startsWith('fraud.')
    )
  ) {
    return 'COMPLIANCE';
  }
  return 'OPERATIONAL';
}

export function getDelegationPermissionForRoleCategory(category: RoleCategory): string | null {
  switch (category) {
    case 'OPERATIONAL':
      return 'roles.assign_operational';
    case 'FINANCIAL':
      return 'roles.assign_financial';
    case 'COMPLIANCE':
      return 'roles.assign_compliance';
    case 'ADMINISTRATIVE':
      return 'roles.assign_administrative';
    case 'STANDARD':
    default:
      return null;
  }
}

export function resolveAccountTypeFromRoles(roleIds: string[]): AccountType {
  if (roleIds.some((r) => ADMINISTRATIVE_ROLE_IDS.has(r))) return 'ADMINISTRATOR';
  if (roleIds.some((r) => !STANDARD_ROLE_IDS.has(r))) return 'STAFF';
  if (roleIds.includes('ROLE_CLIENT')) return 'CLIENT';
  return 'MEMBER';
}

