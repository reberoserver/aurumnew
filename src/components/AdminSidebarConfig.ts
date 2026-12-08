import type { AdminModuleKey, User } from '../types.ts';

export type SidebarCategoryId =
  | 'EXECUTIVE'
  | 'USERS'
  | 'TREASURY'
  | 'MARKETPLACE'
  | 'COMPLIANCE'
  | 'ADMINISTRATION';

export type SidebarIconName =
  | 'LayoutDashboard'
  | 'Users'
  | 'Gift'
  | 'Wallet'
  | 'Database'
  | 'Calendar'
  | 'FileCheck'
  | 'Building2'
  | 'Briefcase'
  | 'BookOpen'
  | 'AlertOctagon'
  | 'FileText'
  | 'ShieldCheck'
  | 'Network'
  | 'Play';

export interface AdminSidebarItemConfig {
  id: AdminModuleKey;
  slug: string;
  labelKey: string;
  icon: SidebarIconName;
  anyOf: string[];
  badgeType?: 'REVIEWS' | 'COMPANY_FUNDING' | 'CLIENT_TASKS' | 'FRAUD';
}

export interface AdminSidebarCategoryConfig {
  id: SidebarCategoryId;
  labelKey: string;
  items: AdminSidebarItemConfig[];
}

export const ADMIN_SIDEBAR_CATEGORIES: AdminSidebarCategoryConfig[] = [
  {
    id: 'EXECUTIVE',
    labelKey: 'adminSidebar.cat.EXECUTIVE',
    items: [
      {
        id: 'OVERVIEW',
        slug: 'overview',
        labelKey: 'admin.tab.OVERVIEW',
        icon: 'LayoutDashboard',
        anyOf: ['dashboard.view', 'reports.view'],
      },
    ],
  },
  {
    id: 'USERS',
    labelKey: 'adminSidebar.cat.USERS',
    items: [
      {
        id: 'MEMBERS',
        slug: 'members',
        labelKey: 'admin.tab.MEMBERS',
        icon: 'Users',
        anyOf: ['users.view', 'kyc.view', 'memberships.view'],
      },
      {
        id: 'REFERRALS',
        slug: 'referrals',
        labelKey: 'admin.tab.REFERRALS',
        icon: 'Gift',
        anyOf: ['referrals.view', 'referrals.manage'],
      },
    ],
  },
  {
    id: 'TREASURY',
    labelKey: 'adminSidebar.cat.TREASURY',
    items: [
      {
        id: 'WALLETS',
        slug: 'wallets',
        labelKey: 'admin.tab.WALLETS',
        icon: 'Wallet',
        anyOf: [
          'wallets.view',
          'finance.view',
          'wallets.credit',
          'wallets.debit',
          'wallets.freeze',
          'wallets.unfreeze',
          'wallets.approve',
        ],
      },
      {
        id: 'COMPANY_FUNDING',
        slug: 'company-funding',
        labelKey: 'admin.tab.COMPANY_FUNDING',
        icon: 'Database',
        anyOf: ['funding.view', 'funding.manage', 'funding.verify', 'funding.approve'],
        badgeType: 'COMPANY_FUNDING',
      },
      {
        id: 'PAYOUTS',
        slug: 'payouts',
        labelKey: 'admin.tab.PAYOUTS',
        icon: 'Calendar',
        anyOf: [
          'payouts.view',
          'payouts.prepare',
          'payouts.approve',
          'payouts.reject',
          'payouts.execute',
          'finance.reconcile',
        ],
      },
    ],
  },
  {
    id: 'MARKETPLACE',
    labelKey: 'adminSidebar.cat.MARKETPLACE',
    items: [
      {
        id: 'REVIEWS',
        slug: 'reviews',
        labelKey: 'admin.tab.REVIEWS',
        icon: 'FileCheck',
        anyOf: ['submissions.view', 'submissions.review'],
        badgeType: 'REVIEWS',
      },
      {
        id: 'CLIENTS',
        slug: 'clients',
        labelKey: 'admin.tab.CLIENTS',
        icon: 'Building2',
        anyOf: ['clients.view', 'clients.manage'],
      },
      {
        id: 'CLIENT_TASKS',
        slug: 'client-tasks',
        labelKey: 'admin.tab.CLIENT_TASKS',
        icon: 'Briefcase',
        anyOf: ['client_tasks.view', 'client_tasks.approve'],
        badgeType: 'CLIENT_TASKS',
      },
      {
        id: 'DIRECTORY',
        slug: 'directory',
        labelKey: 'admin.directoryTab',
        icon: 'BookOpen',
        anyOf: ['directory.view', 'directory.manage'],
      },
    ],
  },
  {
    id: 'COMPLIANCE',
    labelKey: 'adminSidebar.cat.COMPLIANCE',
    items: [
      {
        id: 'FRAUD',
        slug: 'fraud-disputes',
        labelKey: 'admin.tab.FRAUD',
        icon: 'AlertOctagon',
        anyOf: ['fraud.view', 'fraud.investigate', 'disputes.view', 'disputes.manage'],
        badgeType: 'FRAUD',
      },
      {
        id: 'AUDIT',
        slug: 'audit-logs',
        labelKey: 'admin.tab.AUDIT',
        icon: 'FileText',
        anyOf: ['audit_logs.view'],
      },
    ],
  },
  {
    id: 'ADMINISTRATION',
    labelKey: 'adminSidebar.cat.ADMINISTRATION',
    items: [
      {
        id: 'USER_MANAGEMENT',
        slug: 'user-management',
        labelKey: 'admin.tab.USER_MANAGEMENT',
        icon: 'Users',
        anyOf: [
          'users.view',
          'users.create',
          'users.create_member',
          'users.create_staff',
          'users.create_client',
          'users.create_admin',
          'users.update',
          'users.suspend',
          'roles.assign_operational',
          'roles.assign_financial',
          'roles.assign_compliance',
          'roles.assign_administrative',
        ],
      },
      {
        id: 'ROLES_PERMISSIONS',
        slug: 'roles-permissions',
        labelKey: 'admin.tab.ROLES_PERMISSIONS',
        icon: 'ShieldCheck',
        anyOf: [
          'roles.view',
          'roles.manage',
          'permissions.view',
          'permissions.manage',
          'roles.assign_operational',
          'roles.assign_financial',
          'roles.assign_compliance',
          'roles.assign_administrative',
        ],
      },
      {
        id: 'DEPARTMENTS',
        slug: 'departments',
        labelKey: 'admin.tab.DEPARTMENTS',
        icon: 'Network',
        anyOf: ['departments.view', 'departments.manage', 'departments.assign'],
      },
      {
        id: 'TESTS',
        slug: 'tests',
        labelKey: 'admin.tab.TESTS',
        icon: 'Play',
        anyOf: ['system.tests_run'],
      },
    ],
  },
];

export const ALL_ADMIN_SIDEBAR_ITEMS: AdminSidebarItemConfig[] = ADMIN_SIDEBAR_CATEGORIES.flatMap(
  (c) => c.items
);

export const ADMIN_TAB_TO_SLUG: Record<AdminModuleKey, string> = ALL_ADMIN_SIDEBAR_ITEMS.reduce(
  (acc, item) => {
    acc[item.id] = item.slug;
    return acc;
  },
  {} as Record<AdminModuleKey, string>
);

export const ADMIN_SLUG_TO_ITEM: Record<string, AdminSidebarItemConfig> = ALL_ADMIN_SIDEBAR_ITEMS.reduce(
  (acc, item) => {
    acc[item.slug] = item;
    return acc;
  },
  {} as Record<string, AdminSidebarItemConfig>
);

export function resolveAdminTabFromSlug(hashOrSlug: string): AdminModuleKey | null {
  const cleaned = String(hashOrSlug || '')
    .trim()
    .replace(/^#/, '')
    .replace(/^admin\/?/i, '')
    .replace(/^\/+/, '')
    .toLowerCase();
  if (!cleaned) return null;
  if (ADMIN_SLUG_TO_ITEM[cleaned]) {
    return ADMIN_SLUG_TO_ITEM[cleaned].id;
  }
  const byId = ALL_ADMIN_SIDEBAR_ITEMS.find((it) => it.id.toLowerCase() === cleaned);
  return byId ? byId.id : null;
}

export function canAccessAdminModule(
  user: Pick<User, 'status' | 'roles' | 'permissions'> | null | undefined,
  item: AdminSidebarItemConfig
): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  const perms = new Set(Array.isArray(user.permissions) ? user.permissions : []);
  if (!item.anyOf || item.anyOf.length === 0) return true;
  return item.anyOf.some((code) => perms.has(code));
}

export function filterSidebarCategoriesForUser(
  user: Pick<User, 'status' | 'roles' | 'permissions'> | null | undefined
): AdminSidebarCategoryConfig[] {
  if (!user || user.status !== 'ACTIVE') return [];
  const categories: AdminSidebarCategoryConfig[] = [];
  for (const cat of ADMIN_SIDEBAR_CATEGORIES) {
    const visibleItems = cat.items.filter((item) => canAccessAdminModule(user, item));
    if (visibleItems.length > 0) {
      categories.push({ ...cat, items: visibleItems });
    }
  }
  return categories;
}

export function getFirstAuthorizedAdminTab(
  user: Pick<User, 'status' | 'roles' | 'permissions'> | null | undefined
): AdminModuleKey | null {
  const cats = filterSidebarCategoriesForUser(user);
  return cats[0]?.items[0]?.id ?? null;
}
