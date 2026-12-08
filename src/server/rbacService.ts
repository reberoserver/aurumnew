import express, { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { db, generateId, hashPassword, IDatabaseExecutor, logAudit, toSqlDateTime } from './db.ts';
import {
  AccountType,
  ADMIN_ACCESS_CAPABILITY_CODES,
  getDelegationPermissionForRoleCategory,
  getRoleCategory,
  LEGACY_PERMISSION_ALIASES,
  resolveAccountTypeFromRoles,
  RoleCategory,
} from './rbacCatalog.ts';
import { MARKET_CONFIG } from '../config/market.ts';
import { normalizeServerLanguage } from './i18n.ts';

export interface ResolvedRoleDetail {
  id: string;
  roleCode: string;
  roleName: string;
  isSystemRole: boolean;
  isActive: boolean;
  assignedAt: string | null;
  expiresAt: string | null;
}

export interface ResolvedPermissionOverride {
  id: string;
  permissionId: string;
  permissionCode: string;
  effect: 'ALLOW' | 'DENY';
  reason: string;
  grantedBy: string;
  expiresAt: string | null;
  isActive: boolean;
}

export interface ResolvedDepartmentDetail {
  id: string;
  code: string;
  name: string;
  nameFr: string | null;
  nameEn: string | null;
  nameLn: string | null;
  isActive: boolean;
  managerUserId: string | null;
  supervisorUserId: string | null;
}

export interface UserRbacContext {
  userId: string;
  status: string;
  isDemo: boolean;
  roles: string[];
  activeRoleIds: string[];
  roleDetails: ResolvedRoleDetail[];
  permissions: string[];
  permissionSet: Set<string>;
  overrides: ResolvedPermissionOverride[];
  department: ResolvedDepartmentDetail | null;
  isSuperAdmin: boolean;
  canAccessAdmin: boolean;
}

export interface RbacMiddlewareOptions {
  allowDemoAdmin?: boolean;
}

export interface AuthAwareRequest extends Request {
  user?: any;
}

function parseTimestampMs(raw: unknown): number | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  // Normalize 'YYYY-MM-DD HH:MM:SS' (SQL UTC) to ISO-UTC for reliable parsing
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)
    ? str.replace(' ', 'T') + (str.endsWith('Z') ? '' : 'Z')
    : str;
  const ms = Date.parse(isoCandidate);
  return Number.isNaN(ms) ? null : ms;
}

function isNotExpired(expiresAt: unknown, nowMs: number): boolean {
  if (expiresAt === null || expiresAt === undefined || String(expiresAt).trim() === '') {
    return true;
  }
  const ms = parseTimestampMs(expiresAt);
  if (ms === null) return false;
  return ms > nowMs;
}

function expandPermissionAliases(code: string): string[] {
  const results = [code];
  const mapped = LEGACY_PERMISSION_ALIASES[code];
  if (mapped) {
    results.push(...mapped);
  }
  return results;
}

// No long-lived cache: resolved fresh per request so role toggles, expiry, and DENY overrides apply immediately.
export function invalidateUserPermissionsCache(_userId?: string): void {
  // No-op hook retained for explicit invalidation calls from services/tests
}

/**
 * Central Database-Driven Effective Permission Resolver.
 * Accounts for:
 *  1. User active status & non-deleted state
 *  2. Active & non-expired user_roles rows joined with active roles
 *  3. Permissions inherited from active roles
 *  4. Active & non-expired user_permissions ALLOW overrides
 *  5. Active & non-expired user_permissions DENY overrides (strictly wins over ALLOW)
 */
export async function resolveUserRbacContext(userId: string): Promise<UserRbacContext> {
  const userRow = await db.queryOne<any>(
    `SELECT id, status, COALESCE(is_demo, 0) AS is_demo, deleted_at
     FROM users
     WHERE id = ?`,
    [userId]
  );

  if (!userRow || userRow.deleted_at || String(userRow.status || '').toUpperCase() !== 'ACTIVE') {
    return {
      userId,
      status: String(userRow?.status || 'UNKNOWN'),
      isDemo: Number(userRow?.is_demo || 0) === 1,
      roles: [],
      activeRoleIds: [],
      roleDetails: [],
      permissions: [],
      permissionSet: new Set<string>(),
      overrides: [],
      department: null,
      isSuperAdmin: false,
      canAccessAdmin: false,
    };
  }

  const nowMs = Date.now();
  const isDemoUser = Number(userRow.is_demo || 0) === 1;
  if (isDemoUser) {
    return {
      userId,
      status: 'DEMO_DISABLED',
      isDemo: true,
      roles: [],
      activeRoleIds: [],
      roleDetails: [],
      permissions: [],
      permissionSet: new Set<string>(),
      overrides: [],
      department: null,
      isSuperAdmin: false,
      canAccessAdmin: false,
    };
  }

  const rawRoleRows = await db.queryAll<any>(
    `SELECT ur.role_id, ur.assigned_at, ur.expires_at,
            COALESCE(ur.is_active, 1) AS ur_active,
            r.role_code, COALESCE(r.role_name, r.name) AS role_name, r.name,
            COALESCE(r.is_system_role, 0) AS is_system_role,
            COALESCE(r.is_active, 1) AS role_active
     FROM user_roles ur
     JOIN roles r ON ur.role_id = r.id
     WHERE ur.user_id = ?`,
    [userId]
  );

  const activeRoleRows = rawRoleRows.filter((row) => {
    const urActive = Number(row.ur_active ?? 1) === 1;
    const rActive = Number(row.role_active ?? 1) === 1;
    return urActive && rActive && String(row.role_id) !== 'ROLE_DEMO_ADMIN' && isNotExpired(row.expires_at, nowMs);
  });

  const activeRoleIds = activeRoleRows.map((r) => String(r.role_id));
  const roleDetails: ResolvedRoleDetail[] = activeRoleRows.map((r) => ({
    id: String(r.role_id),
    roleCode: String(r.role_code || r.role_id.replace(/^ROLE_/, '')),
    roleName: String(r.role_name || r.name || r.role_id),
    isSystemRole: Number(r.is_system_role || 0) === 1,
    isActive: true,
    assignedAt: r.assigned_at ? String(r.assigned_at) : null,
    expiresAt: r.expires_at ? String(r.expires_at) : null,
  }));

  const effectiveSet = new Set<string>();

  if (activeRoleIds.length > 0) {
    const placeholders = activeRoleIds.map(() => '?').join(', ');
    const rolePermRows = await db.queryAll<any>(
      `SELECT DISTINCT COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS perm_code,
              p.code AS raw_code
       FROM role_permissions rp
       JOIN permissions p ON rp.permission_id = p.id
       WHERE rp.role_id IN (${placeholders})
         AND COALESCE(p.is_active, 1) = 1`,
      activeRoleIds
    );

    for (const row of rolePermRows) {
      const code = String(row.perm_code || row.raw_code || '').trim();
      if (!code || code === 'demo:sandbox_manage' || code === 'demo.sandbox_manage') continue;
      for (const expanded of expandPermissionAliases(code)) {
        effectiveSet.add(expanded);
      }
    }
  }

  const overrideRows = await db.queryAll<any>(
    `SELECT up.id, up.permission_id, up.effect, up.reason, up.granted_by, up.expires_at,
            COALESCE(up.is_active, 1) AS is_active,
            COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS perm_code
     FROM user_permissions up
     JOIN permissions p ON up.permission_id = p.id
     WHERE up.user_id = ?
       AND COALESCE(up.is_active, 1) = 1
       AND COALESCE(p.is_active, 1) = 1`,
    [userId]
  );

  const activeOverrides: ResolvedPermissionOverride[] = [];
  const denyCodes: string[] = [];

  for (const ov of overrideRows) {
    if (!isNotExpired(ov.expires_at, nowMs)) continue;
    const permCode = String(ov.perm_code || '').trim();
    const effect = String(ov.effect || '').toUpperCase() as 'ALLOW' | 'DENY';
    if (!permCode || (effect !== 'ALLOW' && effect !== 'DENY')) continue;
    if (permCode === 'demo:sandbox_manage' || permCode === 'demo.sandbox_manage') continue;

    activeOverrides.push({
      id: String(ov.id),
      permissionId: String(ov.permission_id),
      permissionCode: permCode,
      effect,
      reason: String(ov.reason || ''),
      grantedBy: String(ov.granted_by || ''),
      expiresAt: ov.expires_at ? String(ov.expires_at) : null,
      isActive: true,
    });

    if (effect === 'ALLOW') {
      for (const expanded of expandPermissionAliases(permCode)) {
        effectiveSet.add(expanded);
      }
    } else {
      denyCodes.push(permCode);
    }
  }

  for (const dCode of denyCodes) {
    for (const expanded of expandPermissionAliases(dCode)) {
      effectiveSet.delete(expanded);
    }
    for (const [legacyCode, targets] of Object.entries(LEGACY_PERMISSION_ALIASES)) {
      if (targets.includes(dCode)) {
        effectiveSet.delete(legacyCode);
      }
    }
  }

  const permissions = Array.from(effectiveSet).sort();
  const isSuperAdmin = activeRoleIds.includes('ROLE_SUPER_ADMIN');
  const canAccessAdmin = permissions.some((code) => ADMIN_ACCESS_CAPABILITY_CODES.has(code));

  let department: ResolvedDepartmentDetail | null = null;
  if (true) {
    try {
      const deptRow = await db.queryOne<any>(
        `SELECT up.department_id, up.supervisor_user_id,
                d.code, d.name, d.name_fr, d.name_en, d.name_ln, d.is_active, d.manager_user_id
         FROM user_profiles up
         JOIN departments d ON up.department_id = d.id
         WHERE up.user_id = ?`,
        [userId]
      );
      if (deptRow && Number(deptRow.is_active ?? 1) === 1) {
        department = {
          id: String(deptRow.department_id),
          code: String(deptRow.code),
          name: String(deptRow.name),
          nameFr: deptRow.name_fr ? String(deptRow.name_fr) : null,
          nameEn: deptRow.name_en ? String(deptRow.name_en) : null,
          nameLn: deptRow.name_ln ? String(deptRow.name_ln) : null,
          isActive: true,
          managerUserId: deptRow.manager_user_id ? String(deptRow.manager_user_id) : null,
          supervisorUserId: deptRow.supervisor_user_id ? String(deptRow.supervisor_user_id) : null,
        };
      }
    } catch {
      // Safe fallback if departments table has not been bootstrapped yet
      department = null;
    }
  }

  return {
    userId,
    status: String(userRow.status),
    isDemo: isDemoUser,
    roles: activeRoleIds,
    activeRoleIds,
    roleDetails,
    permissions,
    permissionSet: effectiveSet,
    overrides: activeOverrides,
    department,
    isSuperAdmin,
    canAccessAdmin,
  };
}

export async function recordAdminRbacAudit(params: {
  req?: AuthAwareRequest;
  actorUserId: string;
  targetUserId?: string | null;
  targetRoleId?: string | null;
  action: string;
  module: string;
  permissionCode?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  reason?: string | null;
  executor?: IDatabaseExecutor;
  skipMirrorAudit?: boolean;
}) {
  const correlationId =
    (params.req?.headers?.['x-correlation-id'] as string) ||
    (params.req?.headers?.['x-request-id'] as string) ||
    crypto.randomUUID();
  const ip =
    params.req?.ip ||
    (params.req?.headers?.['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    null;
  const userAgent = params.req?.headers?.['user-agent']
    ? String(params.req.headers['user-agent']).slice(0, 500)
    : null;

  const sanitizeJson = (val: unknown): string | null => {
    if (val === undefined || val === null) return null;
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  };

  const exec = params.executor || db;
  await exec.execute(
    `INSERT INTO admin_audit_logs (
       id, actor_user_id, target_user_id, target_role_id, action, module,
       permission_code, old_value, new_value, reason, ip_address, user_agent, correlation_id
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      generateId('aal'),
      params.actorUserId,
      params.targetUserId ?? null,
      params.targetRoleId ?? null,
      params.action,
      params.module,
      params.permissionCode ?? null,
      sanitizeJson(params.oldValue),
      sanitizeJson(params.newValue),
      params.reason ?? null,
      ip,
      userAgent,
      correlationId,
    ]
  );

  // Mirror into core audit_logs so legacy audit streams remain complete
  if (!params.skipMirrorAudit) {
    await logAudit(
      params.actorUserId,
      params.action,
      params.module.toUpperCase(),
      params.targetUserId || params.targetRoleId || params.permissionCode || 'RBAC',
      {
        targetUserId: params.targetUserId ?? null,
        targetRoleId: params.targetRoleId ?? null,
        permissionCode: params.permissionCode ?? null,
        reason: params.reason ?? null,
        correlationId,
        oldValue: params.oldValue ?? null,
        newValue: params.newValue ?? null,
      },
      ip || '127.0.0.1'
    ).catch(() => {});
  }
}

export function getCreatableAccountTypesForActor(actorCtx: UserRbacContext): AccountType[] {
  if (actorCtx.isSuperAdmin) {
    return ['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR'];
  }
  const allowed: AccountType[] = [];
  const p = actorCtx.permissionSet;
  const hasAnyStaffAssignPerm =
    p.has('roles.manage') ||
    p.has('roles.assign_operational') ||
    p.has('roles.assign_financial') ||
    p.has('roles.assign_compliance');

  if (p.has('users.create_member') || p.has('users.create')) {
    allowed.push('MEMBER');
  }
  if (p.has('users.create_staff') || (p.has('users.create') && hasAnyStaffAssignPerm)) {
    allowed.push('STAFF');
  }
  if (p.has('users.create_client') || p.has('users.create')) {
    allowed.push('CLIENT');
  }
  if (p.has('users.create_admin') && (p.has('roles.manage') || p.has('roles.assign_administrative'))) {
    allowed.push('ADMINISTRATOR');
  }
  return allowed;
}

export function evaluateRoleDelegationAuthority(
  actorCtx: UserRbacContext,
  roleId: string,
  rolePermissionCodes: string[],
  mode: 'ASSIGN' | 'REVOKE'
): { allowed: boolean; category: RoleCategory; error?: string } {
  const category = getRoleCategory(roleId, rolePermissionCodes);

  if (roleId === 'ROLE_SUPER_ADMIN' && !actorCtx.isSuperAdmin) {
    return {
      allowed: false,
      category,
      error: 'Forbidden. Only a Super Administrator can assign or revoke ROLE_SUPER_ADMIN.',
    };
  }

  if (actorCtx.isSuperAdmin) {
    return { allowed: true, category };
  }

  const p = actorCtx.permissionSet;
  const hasFullManage = p.has('roles.manage');
  const requiredCatPerm = getDelegationPermissionForRoleCategory(category);

  if (category === 'STANDARD') {
    const canHandleStandard =
      hasFullManage ||
      p.has('roles.assign_operational') ||
      (roleId === 'ROLE_MEMBER' && (p.has('users.create_member') || p.has('users.create'))) ||
      (roleId === 'ROLE_CLIENT' && (p.has('users.create_client') || p.has('users.create')));
    if (!canHandleStandard) {
      return {
        allowed: false,
        category,
        error: `Forbidden. You lack permission to assign or revoke standard role ${roleId}.`,
      };
    }
    return { allowed: true, category };
  }

  if (!hasFullManage && (!requiredCatPerm || !p.has(requiredCatPerm))) {
    return {
      allowed: false,
      category,
      error: `Forbidden. Assigning or revoking ${category} role "${roleId}" requires ${requiredCatPerm || 'roles.manage'}.`,
    };
  }

  if (mode === 'ASSIGN') {
    for (const code of rolePermissionCodes) {
      if (!p.has(code)) {
        return {
          allowed: false,
          category,
          error: `Delegation authority check failed: role "${roleId}" grants "${code}" which you do not hold.`,
        };
      }
    }
  }

  return { allowed: true, category };
}

// ============================================================================
// CENTRALIZED AUTHORIZATION MIDDLEWARE
// ============================================================================

export function requireAuthentication(req: AuthAwareRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }
  if (req.user.status === 'SUSPENDED') {
    return res.status(403).json({ error: 'Account suspended due to compliance review. Contact compliance@aurum.cd.' });
  }
  if (req.user.status === 'DEACTIVATED') {
    return res.status(403).json({ error: 'This account has been deactivated.' });
  }
  if (req.user.status !== 'ACTIVE') {
    return res.status(403).json({ error: 'Account not active.' });
  }
  next();
}

async function resolveAndEnforcePermissions(
  req: AuthAwareRequest,
  res: Response,
  requiredCodes: string[],
  mode: 'ALL' | 'ANY',
  options?: RbacMiddlewareOptions
): Promise<UserRbacContext | null> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required. Please log in.' });
    return null;
  }
  if (req.user.status !== 'ACTIVE') {
    res.status(403).json({ error: 'Account not active.' });
    return null;
  }

  const ctx = await resolveUserRbacContext(req.user.id);
  req.user.roles = ctx.activeRoleIds;
  req.user.permissions = ctx.permissions;
  req.user.rbacRoles = ctx.roleDetails;
  req.user.permissionOverrides = ctx.overrides;
  req.user.department = ctx.department;
  req.user.canAccessAdmin = ctx.canAccessAdmin;

  const isDemoIdentity =
    Boolean(req.user.isDemo) || ctx.isDemo || ctx.activeRoleIds.includes('ROLE_DEMO_ADMIN');

  if (isDemoIdentity) {
    await logAudit(
      req.user.id,
      'RBAC_DEMO_ACCESS_DENIED',
      'ENDPOINT',
      req.originalUrl,
      { requiredPermissions: requiredCodes, roles: ctx.activeRoleIds, method: req.method },
      req.ip || '127.0.0.1'
    ).catch(() => {});
    res.status(403).json({
      error: 'Demo accounts and demo endpoints have been permanently disabled.',
    });
    return null;
  }

  const authorized =
    mode === 'ALL'
      ? requiredCodes.every((code) => ctx.permissionSet.has(code))
      : requiredCodes.some((code) => ctx.permissionSet.has(code));

  if (!authorized) {
    await logAudit(
      req.user.id,
      'RBAC_ACCESS_DENIED',
      'ENDPOINT',
      req.originalUrl,
      {
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermissions: requiredCodes,
        mode,
        roles: ctx.activeRoleIds,
        method: req.method,
      },
      req.ip || '127.0.0.1'
    ).catch(() => {});
    res.status(403).json({
      error: `Forbidden. Missing required permission (${requiredCodes.join(mode === 'ALL' ? ' + ' : ' or ')}).`,
      code: 'RBAC_PERMISSION_DENIED',
    });
    return null;
  }

  return ctx;
}

export function requirePermission(permissionCode: string, options?: RbacMiddlewareOptions) {
  return async (req: AuthAwareRequest, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveAndEnforcePermissions(req, res, [permissionCode], 'ALL', options);
      if (!ctx) return;
      next();
    } catch (err) {
      console.error('[AURUM-RBAC] Permission check failed:', err);
      return res.status(500).json({ error: 'Authorization check failed.' });
    }
  };
}

export function requireAnyPermission(permissionCodes: string[], options?: RbacMiddlewareOptions) {
  return async (req: AuthAwareRequest, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveAndEnforcePermissions(req, res, permissionCodes, 'ANY', options);
      if (!ctx) return;
      next();
    } catch (err) {
      console.error('[AURUM-RBAC] Permission check failed:', err);
      return res.status(500).json({ error: 'Authorization check failed.' });
    }
  };
}

export function requireAllPermissions(permissionCodes: string[], options?: RbacMiddlewareOptions) {
  return async (req: AuthAwareRequest, res: Response, next: NextFunction) => {
    try {
      const ctx = await resolveAndEnforcePermissions(req, res, permissionCodes, 'ALL', options);
      if (!ctx) return;
      next();
    } catch (err) {
      console.error('[AURUM-RBAC] Permission check failed:', err);
      return res.status(500).json({ error: 'Authorization check failed.' });
    }
  };
}

export function requireOwnershipOrPermission(
  resolveOwnerId: (req: AuthAwareRequest) => string | Promise<string | null | undefined> | null | undefined,
  permissionCode: string,
  options?: RbacMiddlewareOptions
) {
  return async (req: AuthAwareRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required. Please log in.' });
      }
      if (req.user.status !== 'ACTIVE') {
        return res.status(403).json({ error: 'Account not active.' });
      }

      const ctx = await resolveUserRbacContext(req.user.id);
      req.user.roles = ctx.activeRoleIds;
      req.user.permissions = ctx.permissions;

      const ownerId = await resolveOwnerId(req);
      if (ownerId && String(ownerId) === String(req.user.id)) {
        return next();
      }

      const isDemoIdentity =
        Boolean(req.user.isDemo) || ctx.isDemo || ctx.activeRoleIds.includes('ROLE_DEMO_ADMIN');
      if (isDemoIdentity) {
        return res.status(403).json({
          error: 'Demo accounts have been permanently disabled.',
        });
      }

      if (ctx.permissionSet.has(permissionCode)) {
        return next();
      }

      await logAudit(
        req.user.id,
        'RBAC_OWNERSHIP_DENIED',
        'RESOURCE',
        String(ownerId || req.originalUrl),
        { permissionCode, path: req.originalUrl },
        req.ip || '127.0.0.1'
      ).catch(() => {});

      return res.status(403).json({
        error: 'Forbidden. You do not own this resource and lack administrative authorization.',
        code: 'RBAC_OWNERSHIP_DENIED',
      });
    } catch (err) {
      console.error('[AURUM-RBAC] Ownership check failed:', err);
      return res.status(500).json({ error: 'Authorization check failed.' });
    }
  };
}

export function requireSeparationOfDuties(
  action: string,
  checkFn: (req: AuthAwareRequest) => Promise<{ ok: boolean; statusCode?: number; reason?: string; details?: any }>
) {
  return async (req: AuthAwareRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required. Please log in.' });
      }
      const outcome = await checkFn(req);
      if (!outcome.ok) {
        await logAudit(
          req.user.id,
          `SOD_VIOLATION_${action.toUpperCase()}`,
          'FINANCIAL_SOD',
          req.params.id || req.originalUrl,
          { reason: outcome.reason, ...(outcome.details || {}) },
          req.ip || '127.0.0.1'
        ).catch(() => {});

        return res.status(outcome.statusCode || 403).json({
          error: outcome.reason || 'Separation of duties policy blocks self-approval.',
          code: 'SEPARATION_OF_DUTIES_VIOLATION',
        });
      }
      next();
    } catch (err) {
      console.error(`[AURUM-SOD] Separation of duties check error (${action}):`, err);
      return res.status(500).json({ error: 'Separation of duties validation failed.' });
    }
  };
}

// ============================================================================
// ADMINISTRATIVE RBAC MANAGEMENT ROUTER
// ============================================================================

export function createRbacAdminRouter(): express.Router {
  const router = express.Router();

  // 1. List all roles with permission assignments and user counts
  router.get(
    '/admin/rbac/roles',
    requireAnyPermission(['roles.view', 'roles.manage', 'permissions.view']),
    async (_req: AuthAwareRequest, res: Response) => {
      try {
        const roles = await db.queryAll<any>(
          `SELECT r.id,
                  COALESCE(NULLIF(TRIM(r.role_code), ''), r.id) AS role_code,
                  COALESCE(NULLIF(TRIM(r.role_name), ''), r.name) AS role_name,
                  r.name, r.description,
                  COALESCE(r.is_system_role, 0) AS is_system_role,
                  COALESCE(r.is_active, 1) AS is_active,
                  r.created_at, r.updated_at
           FROM roles r
           WHERE r.id != 'ROLE_DEMO_ADMIN'
           ORDER BY COALESCE(r.is_system_role, 0) DESC, r.id ASC`
        );

        const rolePerms = await db.queryAll<any>(
          `SELECT rp.role_id, p.id AS permission_id,
                  COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS permission_code,
                  COALESCE(NULLIF(TRIM(p.permission_name), ''), p.code) AS permission_name,
                  p.module
           FROM role_permissions rp
           JOIN permissions p ON rp.permission_id = p.id
           WHERE COALESCE(p.is_active, 1) = 1`
        );

        const userCounts = await db.queryAll<any>(
          `SELECT ur.role_id, COUNT(DISTINCT ur.user_id) AS active_users
           FROM user_roles ur
           JOIN users u ON ur.user_id = u.id
           WHERE COALESCE(ur.is_active, 1) = 1
             AND u.status = 'ACTIVE'
             AND u.deleted_at IS NULL
           GROUP BY ur.role_id`
        );

        const countMap = new Map<string, number>();
        for (const row of userCounts) {
          countMap.set(String(row.role_id), Number(row.active_users || 0));
        }

        const permsByRole = new Map<string, string[]>();
        const permIdsByRole = new Map<string, string[]>();
        for (const rp of rolePerms) {
          const rId = String(rp.role_id);
          if (!permsByRole.has(rId)) permsByRole.set(rId, []);
          if (!permIdsByRole.has(rId)) permIdsByRole.set(rId, []);
          permsByRole.get(rId)!.push(String(rp.permission_code));
          permIdsByRole.get(rId)!.push(String(rp.permission_id));
        }

        res.json({
          roles: roles.map((r) => ({
            id: String(r.id),
            roleCode: String(r.role_code),
            roleName: String(r.role_name || r.name),
            description: r.description || '',
            isSystemRole: Number(r.is_system_role || 0) === 1,
            isActive: Number(r.is_active ?? 1) === 1,
            activeUserCount: countMap.get(String(r.id)) || 0,
            permissionCodes: Array.from(new Set(permsByRole.get(String(r.id)) || [])).sort(),
            permissionIds: Array.from(new Set(permIdsByRole.get(String(r.id)) || [])).sort(),
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          })),
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Failed listing roles:', err);
        res.status(500).json({ error: 'Failed to load roles.' });
      }
    }
  );

  // 2. Create custom role
  router.post(
    '/admin/rbac/roles',
    requirePermission('roles.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const rawCode = String(req.body?.roleCode || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
        const roleName = String(req.body?.roleName || '').trim();
        const description = String(req.body?.description || '').trim();
        const rawPermissionIds = Array.isArray(req.body?.permissionIds) ? req.body.permissionIds.map(String) : [];
        const rawPermissionCodes: string[] = Array.isArray(req.body?.permissionCodes)
          ? Array.from(new Set<string>(req.body.permissionCodes.map((c: unknown) => String(c))))
          : [];

        if (!rawCode || rawCode.length < 2 || !roleName || roleName.length < 2) {
          return res.status(400).json({ error: 'Valid roleCode and roleName are required.' });
        }
        if (rawCode === 'SUPER_ADMIN' || rawCode === 'ROLE_SUPER_ADMIN') {
          return res.status(403).json({ error: 'Cannot create protected SUPER_ADMIN role.' });
        }

        const roleId = rawCode.startsWith('ROLE_') ? rawCode : `ROLE_${rawCode}`;
        const normalizedCode = roleId.replace(/^ROLE_/, '');

        const existing = await db.queryOne<any>(
          'SELECT id FROM roles WHERE id = ? OR role_code = ? OR name = ?',
          [roleId, normalizedCode, roleName]
        );
        if (existing) {
          return res.status(409).json({ error: 'A role with that code or name already exists.' });
        }

        const resolvedIds = new Set<string>(rawPermissionIds);
        if (rawPermissionCodes.length > 0) {
          const allPerms = await db.queryAll<any>(
            'SELECT id, code, COALESCE(NULLIF(TRIM(permission_code), \'\'), code) AS pcode FROM permissions WHERE COALESCE(is_active, 1) = 1'
          );
          const idByCode = new Map<string, string>();
          for (const p of allPerms) {
            idByCode.set(String(p.pcode), String(p.id));
            idByCode.set(String(p.code), String(p.id));
          }
          for (const code of rawPermissionCodes) {
            const matchedId = idByCode.get(code);
            if (!matchedId) {
              return res.status(400).json({ error: `Unknown permission code: ${code}` });
            }
            resolvedIds.add(matchedId);
          }
        }
        const permissionIds = Array.from(resolvedIds);

        // Delegation check: non-super-admins can only seed permissions they personally hold
        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (permissionIds.length > 0 && !actorCtx.isSuperAdmin) {
          const placeholders = permissionIds.map(() => '?').join(', ');
          const targetPerms = await db.queryAll<any>(
            `SELECT id, COALESCE(NULLIF(TRIM(permission_code), ''), code) AS pcode
             FROM permissions WHERE id IN (${placeholders})`,
            permissionIds
          );
          for (const tp of targetPerms) {
            if (!actorCtx.permissionSet.has(String(tp.pcode))) {
              return res.status(403).json({
                error: `Delegation denied: you cannot assign permission "${tp.pcode}" that you do not hold.`,
              });
            }
          }
        }

        const nowSql = toSqlDateTime();
        await db.execute(
          `INSERT INTO roles (id, role_code, role_name, name, description, is_system_role, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
          [roleId, normalizedCode, roleName, roleName, description || null, nowSql, nowSql]
        );

        for (const permId of permissionIds) {
          await db.execute(
            `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
             VALUES (?, ?, ?, ?)`,
            [`rp_${roleId}_${permId}`, roleId, permId, req.user.id]
          );
        }

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetRoleId: roleId,
          action: 'ROLE_CREATED',
          module: 'roles',
          newValue: { roleId, roleCode: normalizedCode, roleName, description, permissionIds },
          reason: String(req.body?.reason || 'Custom role created'),
        });

        res.status(201).json({
          success: true,
          role: {
            id: roleId,
            roleCode: normalizedCode,
            roleName,
            description,
            isSystemRole: false,
            isActive: true,
          },
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Create role failed:', err);
        res.status(500).json({ error: 'Failed to create role.' });
      }
    }
  );

  // 3. Edit role name/description
  router.patch(
    '/admin/rbac/roles/:id',
    requirePermission('roles.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const roleId = String(req.params.id);
        const existing = await db.queryOne<any>('SELECT * FROM roles WHERE id = ?', [roleId]);
        if (!existing) {
          return res.status(404).json({ error: 'Role not found.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (roleId === 'ROLE_SUPER_ADMIN' && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'Only a Super Administrator may modify ROLE_SUPER_ADMIN metadata.' });
        }

        const newDescription =
          req.body?.description !== undefined ? String(req.body.description).trim() : existing.description;
        const newName =
          req.body?.roleName !== undefined && Number(existing.is_system_role || 0) === 0
            ? String(req.body.roleName).trim()
            : existing.role_name || existing.name;

        await db.execute(
          `UPDATE roles SET role_name = ?, name = ?, description = ?, updated_at = ? WHERE id = ?`,
          [newName, newName, newDescription, toSqlDateTime(), roleId]
        );

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetRoleId: roleId,
          action: 'ROLE_UPDATED',
          module: 'roles',
          oldValue: { roleName: existing.role_name || existing.name, description: existing.description },
          newValue: { roleName: newName, description: newDescription },
          reason: String(req.body?.reason || 'Role description updated'),
        });

        res.json({ success: true });
      } catch (err) {
        console.error('[AURUM-RBAC] Update role failed:', err);
        res.status(500).json({ error: 'Failed to update role.' });
      }
    }
  );

  // 4. Activate / deactivate a role (protects ROLE_SUPER_ADMIN and ROLE_MEMBER)
  router.patch(
    '/admin/rbac/roles/:id/status',
    requirePermission('roles.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const roleId = String(req.params.id);
        const isActive = Boolean(req.body?.isActive);
        const reason = String(req.body?.reason || '').trim();

        if (roleId === 'ROLE_DEMO_ADMIN') {
          return res.status(403).json({ error: 'ROLE_DEMO_ADMIN has been permanently deactivated and cannot be toggled.' });
        }
        const existing = await db.queryOne<any>('SELECT * FROM roles WHERE id = ?', [roleId]);
        if (!existing) {
          return res.status(404).json({ error: 'Role not found.' });
        }
        if (roleId === 'ROLE_SUPER_ADMIN' && !isActive) {
          return res.status(403).json({ error: 'Protected role ROLE_SUPER_ADMIN cannot be deactivated.' });
        }

        const previousActive = Number(existing.is_active ?? 1) === 1;
        await db.execute(
          'UPDATE roles SET is_active = ?, updated_at = ? WHERE id = ?',
          [isActive ? 1 : 0, toSqlDateTime(), roleId]
        );

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetRoleId: roleId,
          action: isActive ? 'ROLE_ACTIVATED' : 'ROLE_DEACTIVATED',
          module: 'roles',
          oldValue: { isActive: previousActive },
          newValue: { isActive },
          reason: reason || (isActive ? 'Role activated' : 'Role deactivated'),
        });

        res.json({ success: true, roleId, isActive });
      } catch (err) {
        console.error('[AURUM-RBAC] Toggle role status failed:', err);
        res.status(500).json({ error: 'Failed to update role status.' });
      }
    }
  );

  // 5. List all granular permissions grouped by module
  router.get(
    '/admin/rbac/permissions',
    requireAnyPermission(['permissions.view', 'roles.view', 'permissions.manage', 'roles.manage']),
    async (_req: AuthAwareRequest, res: Response) => {
      try {
        const permissions = await db.queryAll<any>(
          `SELECT id, code,
                  COALESCE(NULLIF(TRIM(permission_code), ''), code) AS permission_code,
                  COALESCE(NULLIF(TRIM(permission_name), ''), code) AS permission_name,
                  module, description,
                  COALESCE(is_active, 1) AS is_active
           FROM permissions
           WHERE COALESCE(is_active, 1) = 1
             AND code NOT LIKE '%:%'
             AND id != 'perm_demo_sandbox'
           ORDER BY module ASC, permission_code ASC`
        );

        const grouped: Record<string, any[]> = {};
        for (const p of permissions) {
          const mod = String(p.module || 'other');
          if (!grouped[mod]) grouped[mod] = [];
          grouped[mod].push({
            id: String(p.id),
            code: String(p.permission_code || p.code),
            name: String(p.permission_name || p.code),
            module: mod,
            description: p.description || '',
          });
        }

        res.json({
          permissions: permissions.map((p) => ({
            id: String(p.id),
            code: String(p.permission_code || p.code),
            name: String(p.permission_name || p.code),
            module: String(p.module || 'other'),
            description: p.description || '',
          })),
          groupedByModule: grouped,
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Failed loading permissions catalog:', err);
        res.status(500).json({ error: 'Failed to load permissions catalog.' });
      }
    }
  );

  // 6. Update permissions assigned to a role (with delegation and system safety checks)
  router.put(
    '/admin/rbac/roles/:id/permissions',
    requireAllPermissions(['roles.manage', 'permissions.manage']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const roleId = String(req.params.id);
        const permissionCodes: string[] = Array.isArray(req.body?.permissionCodes)
          ? Array.from(new Set(req.body.permissionCodes.map(String)))
          : [];
        const reason = String(req.body?.reason || '').trim();

        if (roleId === 'ROLE_DEMO_ADMIN') {
          return res.status(403).json({ error: 'ROLE_DEMO_ADMIN is retired and cannot hold permissions.' });
        }
        const role = await db.queryOne<any>('SELECT * FROM roles WHERE id = ?', [roleId]);
        if (!role) {
          return res.status(404).json({ error: 'Role not found.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (roleId === 'ROLE_SUPER_ADMIN' && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'Only a Super Administrator may alter ROLE_SUPER_ADMIN permissions.' });
        }
        if (roleId === 'ROLE_SUPER_ADMIN') {
          for (const critical of ['roles.view', 'roles.manage', 'permissions.view', 'permissions.manage']) {
            if (!permissionCodes.includes(critical)) {
              return res.status(400).json({
                error: `Cannot remove critical governance permission "${critical}" from ROLE_SUPER_ADMIN.`,
              });
            }
          }
        }

        const allPerms = await db.queryAll<any>(
          'SELECT id, code, COALESCE(NULLIF(TRIM(permission_code), \'\'), code) AS pcode FROM permissions WHERE COALESCE(is_active, 1) = 1'
        );
        const idByCode = new Map<string, string>();
        for (const p of allPerms) {
          idByCode.set(String(p.pcode), String(p.id));
          idByCode.set(String(p.code), String(p.id));
        }

        const targetPermIds: string[] = [];
        for (const code of permissionCodes) {
          const pId = idByCode.get(code);
          if (!pId) {
            return res.status(400).json({ error: `Unknown permission code: ${code}` });
          }
          if (!actorCtx.isSuperAdmin && !actorCtx.permissionSet.has(code)) {
            return res.status(403).json({
              error: `Delegation authority check failed: you cannot grant "${code}" because you do not hold it.`,
            });
          }
          targetPermIds.push(pId);
        }

        const prevRows = await db.queryAll<any>(
          `SELECT p.id, COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS pcode
           FROM role_permissions rp JOIN permissions p ON rp.permission_id = p.id
           WHERE rp.role_id = ?`,
          [roleId]
        );
        const prevCodes = prevRows.map((r) => String(r.pcode)).sort();

        // Keep legacy colon-delimited rows untouched unless canonical matrix explicitly supersedes them
        const prevSet = new Set(prevRows.map((r) => String(r.id)));
        const nextSet = new Set(targetPermIds);

        for (const pId of targetPermIds) {
          if (!prevSet.has(pId)) {
            await db.execute(
              `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
               VALUES (?, ?, ?, ?)`,
              [`rp_${roleId}_${pId}`, roleId, pId, req.user.id]
            );
          }
        }
        for (const prev of prevRows) {
          const pId = String(prev.id);
          const pCode = String(prev.pcode);
          // Only remove dot-notation / catalog permissions toggled off in matrix
          if ((!pCode.includes(':') || pCode === 'demo:sandbox_manage') && !nextSet.has(pId)) {
            await db.execute(
              'DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?',
              [roleId, pId]
            );
          }
        }

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetRoleId: roleId,
          action: 'ROLE_PERMISSIONS_UPDATED',
          module: 'permissions',
          oldValue: prevCodes,
          newValue: permissionCodes.sort(),
          reason: reason || `Updated permissions matrix for ${roleId}`,
        });

        res.json({ success: true, roleId, permissionCodes: permissionCodes.sort() });
      } catch (err) {
        console.error('[AURUM-RBAC] Update role permissions failed:', err);
        res.status(500).json({ error: 'Failed to update role permissions.' });
      }
    }
  );

  // 6b. Inspect current actor delegation & user-creation authority
  router.get(
    '/admin/rbac/delegation-options',
    requireAnyPermission([
      'users.view',
      'users.create',
      'users.create_member',
      'users.create_staff',
      'users.create_client',
      'users.create_admin',
      'roles.view',
      'roles.manage',
      'roles.assign_operational',
      'roles.assign_financial',
      'roles.assign_compliance',
      'roles.assign_administrative',
    ]),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const actorCtx = await resolveUserRbacContext(req.user.id);
        const creatableAccountTypes = getCreatableAccountTypesForActor(actorCtx);

        const roles = await db.queryAll<any>(
          `SELECT id, role_code, COALESCE(role_name, name) AS role_name, description,
                  COALESCE(is_system_role, 0) AS is_system_role,
                  COALESCE(is_active, 1) AS is_active
           FROM roles
           ORDER BY COALESCE(is_system_role, 0) DESC, role_name ASC`
        );
        const rpRows = await db.queryAll<any>(
          `SELECT rp.role_id, COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS pcode
           FROM role_permissions rp
           JOIN permissions p ON rp.permission_id = p.id
           WHERE COALESCE(p.is_active, 1) = 1`
        );
        const permsByRole = new Map<string, string[]>();
        for (const r of rpRows) {
          const rid = String(r.role_id);
          if (!permsByRole.has(rid)) permsByRole.set(rid, []);
          permsByRole.get(rid)!.push(String(r.pcode));
        }

        const assignableRoles = roles
          .filter((r) => Number(r.is_active ?? 1) === 1 && String(r.id) !== 'ROLE_DEMO_ADMIN')
          .map((r) => {
            const roleId = String(r.id);
            const rPerms = permsByRole.get(roleId) || [];
            const check = evaluateRoleDelegationAuthority(actorCtx, roleId, rPerms, 'ASSIGN');
            return {
              id: roleId,
              roleCode: String(r.role_code || roleId.replace(/^ROLE_/, '')),
              roleName: String(r.role_name || roleId),
              description: String(r.description || ''),
              isSystemRole: Number(r.is_system_role || 0) === 1,
              category: check.category,
              canAssign: check.allowed,
              blockReason: check.allowed ? null : (check.error || null),
            };
          });

        res.json({
          isSuperAdmin: actorCtx.isSuperAdmin,
          creatableAccountTypes,
          assignableRoles,
          canAssignDepartments:
            actorCtx.isSuperAdmin ||
            actorCtx.permissionSet.has('departments.assign') ||
            actorCtx.permissionSet.has('departments.manage'),
          canUpdateUsers: actorCtx.isSuperAdmin || actorCtx.permissionSet.has('users.update'),
          canSuspendUsers: actorCtx.isSuperAdmin || actorCtx.permissionSet.has('users.suspend'),
          canManageOverrides: actorCtx.isSuperAdmin || actorCtx.permissionSet.has('permissions.manage'),
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Delegation options failed:', err);
        res.status(500).json({ error: 'Failed to load delegation options.' });
      }
    }
  );

  // 7. List users + RBAC assignments & overrides (supports search, accountType, roleId, status, departmentId, pagination)
  router.get(
    '/admin/rbac/users',
    requireAnyPermission(['users.view', 'roles.view', 'permissions.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const search = String(req.query.search || '').trim().toLowerCase();
        const staffOnly = req.query.staffOnly === 'true';
        const accountTypeFilter = String(req.query.accountType || 'ALL').trim().toUpperCase();
        const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
        const departmentFilter = String(req.query.departmentId || 'ALL').trim();
        const roleFilter = String(req.query.roleId || 'ALL').trim();

        if (accountTypeFilter !== 'ALL' && !['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR'].includes(accountTypeFilter)) {
          return res.status(400).json({ error: 'Invalid accountType filter.' });
        }
        if (statusFilter !== 'ALL' && !['ACTIVE', 'SUSPENDED', 'DEACTIVATED'].includes(statusFilter)) {
          return res.status(400).json({ error: 'Invalid status filter.' });
        }

        const hasPaginationParam = req.query.page !== undefined || req.query.pageSize !== undefined;
        const parsedPage = Number(req.query.page);
        const parsedPageSize = Number(req.query.pageSize);
        if (req.query.page !== undefined && (!Number.isInteger(parsedPage) || parsedPage < 1)) {
          return res.status(400).json({ error: 'page must be a positive integer.' });
        }
        if (req.query.pageSize !== undefined && (!Number.isInteger(parsedPageSize) || parsedPageSize < 1 || parsedPageSize > 100)) {
          return res.status(400).json({ error: 'pageSize must be an integer between 1 and 100.' });
        }
        const page = hasPaginationParam ? (parsedPage || 1) : 1;
        const pageSize = hasPaginationParam ? (parsedPageSize || 20) : 0;

        const users = await db.queryAll<any>(
          `SELECT u.id, u.email, u.phone_number, u.status, COALESCE(u.account_type, 'MEMBER') AS account_type,
                  u.last_login_at, u.created_by, creator.email AS created_by_email,
                  COALESCE(u.is_demo, 0) AS is_demo, u.created_at,
                  up.first_name, up.last_name, up.city, up.country_code, up.preferred_language,
                  up.department_id, up.supervisor_user_id,
                  d.code AS department_code, d.name AS department_name,
                  d.name_fr AS department_name_fr, d.name_en AS department_name_en,
                  COALESCE(d.is_active, 1) AS department_active
           FROM users u
           LEFT JOIN user_profiles up ON u.id = up.user_id
           LEFT JOIN departments d ON up.department_id = d.id
           LEFT JOIN users creator ON u.created_by = creator.id
           WHERE u.deleted_at IS NULL AND COALESCE(u.is_demo, 0) = 0
           ORDER BY u.created_at DESC`
        );

        const roleAssignments = await db.queryAll<any>(
          `SELECT ur.user_id, ur.role_id, ur.assigned_by, ur.assigned_at, ur.expires_at,
                  COALESCE(ur.is_active, 1) AS ur_active, ur.reason,
                  COALESCE(r.role_name, r.name) AS role_name, COALESCE(r.is_active, 1) AS role_active
           FROM user_roles ur
           JOIN roles r ON ur.role_id = r.id`
        );

        const overrides = await db.queryAll<any>(
          `SELECT up.id, up.user_id, up.permission_id, up.effect, up.reason, up.granted_by, up.expires_at,
                  up.created_at, COALESCE(up.is_active, 1) AS is_active,
                  COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS permission_code,
                  COALESCE(NULLIF(TRIM(p.permission_name), ''), p.code) AS permission_name
           FROM user_permissions up
           JOIN permissions p ON up.permission_id = p.id
           WHERE COALESCE(up.is_active, 1) = 1`
        );

        const rolesByUser = new Map<string, any[]>();
        for (const r of roleAssignments) {
          const uid = String(r.user_id);
          if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
          rolesByUser.get(uid)!.push({
            roleId: String(r.role_id),
            roleName: String(r.role_name || r.role_id),
            assignedBy: r.assigned_by || null,
            assignedAt: r.assigned_at || null,
            expiresAt: r.expires_at || null,
            isActive: Number(r.ur_active ?? 1) === 1 && Number(r.role_active ?? 1) === 1,
            reason: r.reason || null,
          });
        }

        const overridesByUser = new Map<string, any[]>();
        for (const o of overrides) {
          const uid = String(o.user_id);
          if (!overridesByUser.has(uid)) overridesByUser.set(uid, []);
          overridesByUser.get(uid)!.push({
            id: String(o.id),
            permissionId: String(o.permission_id),
            permissionCode: String(o.permission_code),
            permissionName: String(o.permission_name),
            effect: String(o.effect),
            reason: String(o.reason),
            grantedBy: String(o.granted_by),
            expiresAt: o.expires_at || null,
            createdAt: o.created_at,
          });
        }

        const allMapped = users.map((u) => {
          const userRoles = rolesByUser.get(String(u.id)) || [];
          const activeRoleIds = userRoles.filter((r) => r.isActive).map((r) => r.roleId);
          const hasAdminRole = activeRoleIds.some((id) => !['ROLE_MEMBER', 'ROLE_CLIENT'].includes(id));
          const resolvedType: AccountType =
            u.account_type && ['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR'].includes(String(u.account_type).toUpperCase())
              ? (String(u.account_type).toUpperCase() as AccountType)
              : resolveAccountTypeFromRoles(activeRoleIds);

          return {
            id: String(u.id),
            email: String(u.email),
            phoneNumber: String(u.phone_number || ''),
            firstName: String(u.first_name || ''),
            lastName: String(u.last_name || ''),
            fullName: `${u.first_name || ''} ${u.last_name || ''}`.trim() || String(u.email),
            status: String(u.status),
            accountType: resolvedType,
            lastLoginAt: u.last_login_at ? String(u.last_login_at) : null,
            createdBy: u.created_by ? String(u.created_by) : null,
            createdByEmail: u.created_by_email ? String(u.created_by_email) : null,
            isDemo: Number(u.is_demo || 0) === 1,
            city: u.city || MARKET_CONFIG.launchCity,
            countryCode: u.country_code || MARKET_CONFIG.countryCode,
            preferredLanguage: normalizeServerLanguage(u.preferred_language) || MARKET_CONFIG.defaultLanguage,
            departmentId: u.department_id ? String(u.department_id) : null,
            departmentCode: u.department_code ? String(u.department_code) : null,
            departmentName: u.department_name ? String(u.department_name) : null,
            departmentNameFr: u.department_name_fr ? String(u.department_name_fr) : null,
            departmentNameEn: u.department_name_en ? String(u.department_name_en) : null,
            departmentActive: u.department_id ? Number(u.department_active ?? 1) === 1 : null,
            supervisorUserId: u.supervisor_user_id ? String(u.supervisor_user_id) : null,
            hasStaffRole: hasAdminRole,
            roles: userRoles,
            overrides: overridesByUser.get(String(u.id)) || [],
            createdAt: u.created_at,
          };
        });

        const summaryCounts = {
          total: allMapped.length,
          byAccountType: {
            MEMBER: allMapped.filter((u) => u.accountType === 'MEMBER').length,
            STAFF: allMapped.filter((u) => u.accountType === 'STAFF').length,
            CLIENT: allMapped.filter((u) => u.accountType === 'CLIENT').length,
            ADMINISTRATOR: allMapped.filter((u) => u.accountType === 'ADMINISTRATOR').length,
          },
          byStatus: {
            ACTIVE: allMapped.filter((u) => u.status === 'ACTIVE').length,
            SUSPENDED: allMapped.filter((u) => u.status === 'SUSPENDED').length,
            DEACTIVATED: allMapped.filter((u) => u.status === 'DEACTIVATED').length,
          },
        };

        let items = allMapped;
        if (staffOnly) {
          items = items.filter((u) => u.hasStaffRole || u.overrides.length > 0);
        }
        if (accountTypeFilter !== 'ALL') {
          items = items.filter((u) => u.accountType === accountTypeFilter);
        }
        if (statusFilter !== 'ALL') {
          items = items.filter((u) => u.status.toUpperCase() === statusFilter);
        }
        if (departmentFilter !== 'ALL') {
          if (departmentFilter === 'UNASSIGNED') {
            items = items.filter((u) => !u.departmentId);
          } else {
            items = items.filter((u) => u.departmentId === departmentFilter);
          }
        }
        if (roleFilter !== 'ALL') {
          if (roleFilter === 'NONE' || roleFilter === 'UNASSIGNED') {
            items = items.filter((u) => !u.roles.some((r) => r.isActive));
          } else {
            items = items.filter((u) => u.roles.some((r) => r.isActive && r.roleId === roleFilter));
          }
        }
        if (search) {
          items = items.filter(
            (u) =>
              u.email.toLowerCase().includes(search) ||
              u.fullName.toLowerCase().includes(search) ||
              u.phoneNumber.toLowerCase().includes(search) ||
              u.id.toLowerCase().includes(search) ||
              u.accountType.toLowerCase().includes(search) ||
              (u.departmentName || '').toLowerCase().includes(search) ||
              u.roles.some((r) => r.roleId.toLowerCase().includes(search) || r.roleName.toLowerCase().includes(search))
          );
        }

        const total = items.length;
        const effectivePageSize = hasPaginationParam ? pageSize : Math.max(total, 1);
        const totalPages = Math.max(1, Math.ceil(total / effectivePageSize));
        const safePage = Math.min(page, totalPages);
        const pagedItems = hasPaginationParam
          ? items.slice((safePage - 1) * pageSize, safePage * pageSize)
          : items;

        res.json({
          users: pagedItems,
          pagination: {
            page: hasPaginationParam ? safePage : 1,
            pageSize: hasPaginationParam ? pageSize : total || 20,
            total,
            totalPages: hasPaginationParam ? totalPages : 1,
          },
          summaryCounts,
        });
      } catch (err) {
        console.error('[AURUM-RBAC] List users access failed:', err);
        res.status(500).json({ error: 'Failed to list RBAC users.' });
      }
    }
  );

  // 8. Atomic Multi-Type Account Creation (MEMBER | STAFF | CLIENT | ADMINISTRATOR)
  router.post(
    '/admin/rbac/users',
    requireAnyPermission([
      'users.create',
      'users.create_member',
      'users.create_staff',
      'users.create_client',
      'users.create_admin',
    ]),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const phoneNumber = String(req.body?.phoneNumber || '').trim();
        const rawCreationMode = req.body?.creationMode !== undefined ? String(req.body.creationMode).trim().toUpperCase() : 'PASSWORD';
        if (rawCreationMode !== 'PASSWORD' && rawCreationMode !== 'INVITE') {
          return res.status(400).json({ error: 'Invalid creationMode. Must be PASSWORD or INVITE.' });
        }
        const creationMode: 'PASSWORD' | 'INVITE' = rawCreationMode;
        const password = String(req.body?.password || '');
        const firstName = String(req.body?.firstName || '').trim();
        const lastName = String(req.body?.lastName || '').trim();
        const rawRoleIds: string[] = Array.isArray(req.body?.roleIds) && req.body.roleIds.length > 0
          ? Array.from(new Set(req.body.roleIds.map((r: unknown) => String(r).trim()).filter(Boolean)))
          : [];
        const rawAccountType = req.body?.accountType ? String(req.body.accountType).trim().toUpperCase() : '';
        const reason = String(req.body?.reason || '').trim();
        const rawRequestedStatus = req.body?.status !== undefined ? String(req.body.status).trim().toUpperCase() : 'ACTIVE';
        if (rawRequestedStatus !== 'ACTIVE' && rawRequestedStatus !== 'SUSPENDED') {
          return res.status(400).json({ error: 'Initial status must be ACTIVE or SUSPENDED.' });
        }
        const status: 'ACTIVE' | 'SUSPENDED' = rawRequestedStatus;
        const countryCode = String(req.body?.countryCode || MARKET_CONFIG.countryCode).trim().toUpperCase().slice(0, 8) || 'CD';
        const city = String(req.body?.city || MARKET_CONFIG.launchCity).trim().slice(0, 100) || MARKET_CONFIG.launchCity;
        const preferredLanguage = normalizeServerLanguage(req.body?.preferredLanguage) || MARKET_CONFIG.defaultLanguage;

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phoneNumber.length < 6 || !firstName || !lastName) {
          return res.status(400).json({
            error: 'Valid email, phoneNumber, firstName, and lastName are required.',
          });
        }
        if (rawAccountType && !['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR'].includes(rawAccountType)) {
          return res.status(400).json({
            error: 'Invalid accountType. Must be MEMBER, STAFF, CLIENT, or ADMINISTRATOR.',
          });
        }
        if (rawRoleIds.some((r) => !/^[A-Za-z0-9_:-]{2,64}$/.test(r))) {
          return res.status(400).json({ error: 'Invalid roleId format in roleIds.' });
        }
        if (creationMode === 'PASSWORD' && password.length < 10) {
          return res.status(400).json({
            error: 'Password (minimum 10 characters) is required when using Password mode.',
          });
        }

        const initialRolesForInference = rawRoleIds.length > 0
          ? rawRoleIds
          : rawAccountType === 'CLIENT'
            ? ['ROLE_CLIENT']
            : ['ROLE_MEMBER'];
        const accountType: AccountType = (['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR'].includes(rawAccountType)
          ? rawAccountType
          : resolveAccountTypeFromRoles(initialRolesForInference)) as AccountType;

        if (rawRoleIds.includes('ROLE_DEMO_ADMIN')) {
          return res.status(403).json({
            error: 'ROLE_DEMO_ADMIN has been retired and cannot be provisioned.',
          });
        }

        let effectiveRoleIds: string[] = rawRoleIds;
        if (accountType === 'MEMBER') {
          if (rawRoleIds.some((r) => r !== 'ROLE_MEMBER')) {
            return res.status(400).json({ error: 'MEMBER accounts may only hold ROLE_MEMBER at creation.' });
          }
          effectiveRoleIds = ['ROLE_MEMBER'];
        } else if (accountType === 'CLIENT') {
          if (rawRoleIds.some((r) => r !== 'ROLE_CLIENT')) {
            return res.status(400).json({ error: 'CLIENT accounts may only hold ROLE_CLIENT at creation.' });
          }
          effectiveRoleIds = ['ROLE_CLIENT'];
        } else if (accountType === 'STAFF') {
          if (
            effectiveRoleIds.length === 0 ||
            effectiveRoleIds.some((r) => ['ROLE_SUPER_ADMIN', 'ROLE_ADMIN'].includes(r))
          ) {
            return res.status(400).json({
              error: 'STAFF accounts must specify non-administrator staff roles (use ADMINISTRATOR account type for admin roles).',
            });
          }
          if (!effectiveRoleIds.some((r) => !['ROLE_MEMBER', 'ROLE_CLIENT'].includes(r))) {
            return res.status(400).json({ error: 'STAFF accounts require at least one operational, finance, compliance, or support role.' });
          }
        } else if (accountType === 'ADMINISTRATOR') {
          if (!effectiveRoleIds.some((r) => r === 'ROLE_ADMIN' || r === 'ROLE_SUPER_ADMIN')) {
            return res.status(400).json({
              error: 'ADMINISTRATOR accounts require ROLE_ADMIN or ROLE_SUPER_ADMIN.',
            });
          }
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        const creatable = getCreatableAccountTypesForActor(actorCtx);
        if (!creatable.includes(accountType)) {
          return res.status(403).json({
            error: `Forbidden. You do not hold permission to create ${accountType} accounts.`,
          });
        }

        // Load roles and verify every assigned role exists, is active, and passes category + subset delegation
        const rolePh = effectiveRoleIds.map(() => '?').join(', ');
        const targetRoles = await db.queryAll<any>(
          `SELECT id, COALESCE(is_active, 1) AS is_active FROM roles WHERE id IN (${rolePh})`,
          effectiveRoleIds
        );
        if (targetRoles.length !== effectiveRoleIds.length || targetRoles.some((r) => Number(r.is_active ?? 1) !== 1)) {
          return res.status(400).json({ error: 'One or more selected roles do not exist or are inactive.' });
        }

        const rolePermRows = await db.queryAll<any>(
          `SELECT rp.role_id, COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS pcode
           FROM role_permissions rp
           JOIN permissions p ON rp.permission_id = p.id
           WHERE rp.role_id IN (${rolePh}) AND COALESCE(p.is_active, 1) = 1`,
          effectiveRoleIds
        );
        const permsByRole = new Map<string, string[]>();
        for (const r of rolePermRows) {
          const rid = String(r.role_id);
          if (!permsByRole.has(rid)) permsByRole.set(rid, []);
          permsByRole.get(rid)!.push(String(r.pcode));
        }

        for (const rId of effectiveRoleIds) {
          const check = evaluateRoleDelegationAuthority(actorCtx, rId, permsByRole.get(rId) || [], 'ASSIGN');
          if (!check.allowed) {
            return res.status(403).json({ error: check.error || 'Forbidden delegation authority.' });
          }
        }

        const existing = await db.queryOne<any>(
          'SELECT id FROM users WHERE LOWER(email) = ? OR phone_number = ?',
          [email, phoneNumber]
        );
        if (existing) {
          return res.status(409).json({ error: 'A user with this email or phone number already exists.' });
        }

        const departmentId = req.body?.departmentId ? String(req.body.departmentId).trim() : null;
        if (departmentId) {
          if (accountType === 'MEMBER' || accountType === 'CLIENT') {
            return res.status(400).json({ error: 'Department assignment applies only to STAFF and ADMINISTRATOR accounts.' });
          }
          if (!actorCtx.isSuperAdmin && !actorCtx.permissionSet.has('departments.assign') && !actorCtx.permissionSet.has('departments.manage')) {
            return res.status(403).json({
              error: 'Forbidden. Assigning departments requires departments.assign permission.',
            });
          }
          const deptRow = await db.queryOne<any>('SELECT id, is_active FROM departments WHERE id = ?', [departmentId]);
          if (!deptRow || Number(deptRow.is_active ?? 1) !== 1) {
            return res.status(400).json({ error: 'Selected department does not exist or is inactive.' });
          }
        }

        const businessName = String(req.body?.businessName || `${firstName} ${lastName}`).trim().slice(0, 150);
        const clientType = String(req.body?.clientType || 'BUSINESS').trim().toUpperCase() === 'INDIVIDUAL'
          ? 'INDIVIDUAL'
          : 'BUSINESS';
        const clientCountry = String(req.body?.country || MARKET_CONFIG.countryNameEn).trim().slice(0, 100) || MARKET_CONFIG.countryNameEn;
        const businessDescription = String(req.body?.businessDescription || 'Provisioned by AURUM Administration').trim().slice(0, 500);
        const verifyClientImmediately = Boolean(req.body?.verifyClient) && (actorCtx.isSuperAdmin || actorCtx.permissionSet.has('clients.manage'));

        const userId = generateId('usr');
        const passwordHash =
          creationMode === 'INVITE'
            ? `!INVITE_PENDING!${crypto.randomBytes(32).toString('hex')}`
            : await hashPassword(password);
        const nowSql = toSqlDateTime();
        const inviteRawToken = creationMode === 'INVITE' ? crypto.randomBytes(32).toString('hex') : null;
        const inviteExpiresSql =
          creationMode === 'INVITE' ? toSqlDateTime(new Date(Date.now() + 48 * 3600000)) : null;
        const preferredCurrency = MARKET_CONFIG.primaryCurrency;
        const auditReason = reason || `Provisioned ${accountType} account via User Management`;

        let createdClientId: string | null = null;

        await db.transaction(async (trx) => {
          const dupTrx = await trx.queryOne<any>(
            'SELECT id FROM users WHERE LOWER(email) = ? OR phone_number = ?',
            [email, phoneNumber]
          );
          if (dupTrx) {
            throw Object.assign(new Error('A user with this email or phone number already exists.'), { statusCode: 409 });
          }

          await trx.execute(
            `INSERT INTO users (
               id, email, phone_number, password_hash, status, account_type,
               must_rotate_password, created_by, email_verified_at, phone_verified_at, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              userId,
              email,
              phoneNumber,
              passwordHash,
              status,
              accountType,
              creationMode === 'INVITE' ? 1 : 0,
              req.user.id,
              nowSql,
              nowSql,
              nowSql,
              nowSql,
            ]
          );

          await trx.execute(
            `INSERT INTO user_profiles (
               user_id, first_name, last_name, country_code, city, momo_number, momo_account_name,
               preferred_currency, preferred_language, department_id, department_assigned_at, department_assigned_by
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              userId,
              firstName,
              lastName,
              countryCode,
              city,
              phoneNumber,
              `${firstName} ${lastName}`.slice(0, 150),
              preferredCurrency,
              preferredLanguage,
              departmentId,
              departmentId ? nowSql : null,
              departmentId ? req.user.id : null,
            ]
          );

          if (departmentId) {
            await trx.execute(
              `INSERT INTO department_assignment_history (
                 id, user_id, previous_department_id, new_department_id,
                 previous_supervisor_user_id, new_supervisor_user_id, assigned_by, reason, created_at
               )
               VALUES (?, ?, NULL, ?, NULL, NULL, ?, ?, ?)`,
              [generateId('dah'), userId, departmentId, req.user.id, auditReason, nowSql]
            );
          }

          for (const roleId of effectiveRoleIds) {
            await trx.execute(
              `INSERT INTO user_roles (id, user_id, role_id, assigned_by, is_active, reason)
               VALUES (?, ?, ?, ?, 1, ?)`,
              [`ur_${userId}_${roleId}`, userId, roleId, req.user.id, auditReason]
            );
          }

          if (accountType === 'MEMBER') {
            await trx.execute(
              `INSERT OR IGNORE INTO wallets (id, user_id, currency, pending_balance, approved_balance, available_balance, promotional_balance, reserved_payout_balance, total_paid_earnings)
               VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0)`,
              [generateId('wal'), userId, preferredCurrency]
            );
            await trx.execute(
              `INSERT OR IGNORE INTO user_kyc (id, user_id, document_type, document_number, status)
               VALUES (?, ?, 'NATIONAL_ID', 'PENDING', 'UNSUBMITTED')`,
              [generateId('kyc'), userId]
            );
            const refCode = `AUR-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
            await trx.execute(
              `INSERT OR IGNORE INTO referral_profiles (id, user_id, owner_type, client_id, referral_code, is_active, created_at, updated_at)
               VALUES (?, ?, 'MEMBER', NULL, ?, 1, ?, ?)`,
              [generateId('rpf'), userId, refCode, nowSql, nowSql]
            );
          } else if (accountType === 'CLIENT') {
            createdClientId = generateId('cli');
            await trx.execute(
              `INSERT INTO external_clients (
                 id, user_id, business_name, client_type, contact_person, email, phone_number, country,
                 business_description, account_status, verification_status, registered_at, created_at, updated_at
               )
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                createdClientId,
                userId,
                businessName,
                clientType,
                `${firstName} ${lastName}`,
                email,
                phoneNumber,
                clientCountry,
                businessDescription,
                verifyClientImmediately ? 'ACTIVE' : 'PENDING_VERIFICATION',
                verifyClientImmediately ? 'VERIFIED' : 'PENDING',
                nowSql,
                nowSql,
                nowSql,
              ]
            );
            await trx.execute(
              `INSERT INTO client_funding_accounts (
                 id, client_id, currency, total_verified_deposits, available_balance,
                 reserved_task_budget, spent_task_budget, refunded_funds, created_at, updated_at
               )
               VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`,
              [generateId('cfa'), createdClientId, preferredCurrency, nowSql, nowSql]
            );
          }

          if (creationMode === 'INVITE' && inviteRawToken && inviteExpiresSql) {
            const inviteHash = crypto.createHash('sha256').update(inviteRawToken).digest('hex');
            await trx.execute(
              `INSERT INTO password_reset_tokens (id, user_id, token_hash, purpose, expires_at, requested_ip, created_at)
               VALUES (?, ?, ?, 'ACCOUNT_INVITE', ?, ?, ?)`,
              [generateId('prt'), userId, inviteHash, inviteExpiresSql, req.ip || '127.0.0.1', nowSql]
            );
          }

          await recordAdminRbacAudit({
            req,
            actorUserId: req.user.id,
            targetUserId: userId,
            action: 'ADMIN_USER_CREATED',
            module: 'users',
            newValue: {
              email,
              accountType,
              creationMode,
              status,
              fullName: `${firstName} ${lastName}`,
              roleIds: effectiveRoleIds,
              departmentId,
              clientId: createdClientId,
            },
            reason: auditReason,
            executor: trx,
            skipMirrorAudit: true,
          });
        });

        await logAudit(
          req.user.id,
          'ADMIN_USER_CREATED',
          'USER',
          userId,
          { email, accountType, creationMode, status, roleIds: effectiveRoleIds, departmentId, reason: auditReason },
          req.ip || '127.0.0.1'
        ).catch(() => {});

        res.status(201).json({
          success: true,
          inviteIssued: creationMode === 'INVITE',
          inviteExpiresAt: inviteExpiresSql,
          user: {
            id: userId,
            email,
            phoneNumber,
            firstName,
            lastName,
            fullName: `${firstName} ${lastName}`,
            accountType,
            roleIds: effectiveRoleIds,
            departmentId,
            status,
            clientId: createdClientId,
          },
        });
      } catch (err: any) {
        console.error('[AURUM-RBAC] Create user failed:', err);
        const code = err.statusCode || 500;
        res.status(code).json({ error: err.statusCode ? err.message : 'Failed to create user account.' });
      }
    }
  );

  // 9. Inspect effective access & overrides for specific user
  router.get(
    '/admin/rbac/users/:id/access',
    requireAnyPermission(['users.view', 'roles.view', 'permissions.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetId = String(req.params.id);
        const userRow = await db.queryOne<any>(
          `SELECT u.id, u.email, u.status, COALESCE(u.is_demo, 0) AS is_demo, up.first_name, up.last_name
           FROM users u LEFT JOIN user_profiles up ON u.id = up.user_id
           WHERE u.id = ?`,
          [targetId]
        );
        if (!userRow) {
          return res.status(404).json({ error: 'User not found.' });
        }

        const ctx = await resolveUserRbacContext(targetId);
        const allRoles = await db.queryAll<any>(
          `SELECT ur.role_id, ur.assigned_by, ur.assigned_at, ur.expires_at,
                  COALESCE(ur.is_active, 1) AS ur_active, ur.reason,
                  COALESCE(r.role_name, r.name) AS role_name, COALESCE(r.is_active, 1) AS role_active
           FROM user_roles ur JOIN roles r ON ur.role_id = r.id
           WHERE ur.user_id = ?`,
          [targetId]
        );

        const allOverrides = await db.queryAll<any>(
          `SELECT up.*, COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS permission_code,
                  COALESCE(NULLIF(TRIM(p.permission_name), ''), p.code) AS permission_name
           FROM user_permissions up JOIN permissions p ON up.permission_id = p.id
           WHERE up.user_id = ?
           ORDER BY up.created_at DESC`,
          [targetId]
        );

        res.json({
          user: {
            id: String(userRow.id),
            email: String(userRow.email),
            fullName: `${userRow.first_name || ''} ${userRow.last_name || ''}`.trim() || String(userRow.email),
            status: String(userRow.status),
            isDemo: Number(userRow.is_demo || 0) === 1,
          },
          assignedRoles: allRoles.map((r) => ({
            roleId: String(r.role_id),
            roleName: String(r.role_name),
            assignedBy: r.assigned_by || null,
            assignedAt: r.assigned_at || null,
            expiresAt: r.expires_at || null,
            isActive: Number(r.ur_active ?? 1) === 1 && Number(r.role_active ?? 1) === 1,
            reason: r.reason || null,
          })),
          overrides: allOverrides.map((o) => ({
            id: String(o.id),
            permissionId: String(o.permission_id),
            permissionCode: String(o.permission_code),
            permissionName: String(o.permission_name),
            effect: String(o.effect),
            reason: String(o.reason),
            grantedBy: String(o.granted_by),
            isActive: Number(o.is_active ?? 1) === 1,
            expiresAt: o.expires_at || null,
            revokedBy: o.revoked_by || null,
            revokedAt: o.revoked_at || null,
            createdAt: o.created_at,
          })),
          effectivePermissions: ctx.permissions,
          department: ctx.department,
          canAccessAdmin: ctx.canAccessAdmin,
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Get user access failed:', err);
        res.status(500).json({ error: 'Failed to inspect user RBAC access.' });
      }
    }
  );

  // 10. Assign role to user (granular category + subset delegation + anti-escalation)
  router.post(
    '/admin/rbac/users/:id/roles',
    requireAnyPermission([
      'roles.manage',
      'roles.assign_operational',
      'roles.assign_financial',
      'roles.assign_compliance',
      'roles.assign_administrative',
    ]),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id || '').trim();
        const roleId = String(req.body?.roleId || '').trim();
        const reason = String(req.body?.reason || '').trim();
        const expiresAtRaw = req.body?.expiresAt ? String(req.body.expiresAt).trim() : null;

        if (!targetUserId || !/^[A-Za-z0-9_:-]{2,128}$/.test(targetUserId)) {
          return res.status(400).json({ error: 'Invalid user ID.' });
        }
        if (!roleId || !/^[A-Za-z0-9_:-]{2,64}$/.test(roleId)) {
          return res.status(400).json({ error: 'Valid roleId is required.' });
        }
        if (!reason || reason.length < 3) {
          return res.status(400).json({ error: 'A clear audit reason (min 3 characters) is required for role assignment.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (targetUserId === req.user.id && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Self-modification denied: you cannot modify or elevate your own role assignments.',
          });
        }
        if (roleId === 'ROLE_SUPER_ADMIN' && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Forbidden. Only a Super Administrator can assign ROLE_SUPER_ADMIN.',
          });
        }

        const targetUser = await db.queryOne<any>(
          'SELECT id, email, COALESCE(is_demo, 0) AS is_demo, deleted_at FROM users WHERE id = ?',
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        const targetCtx = await resolveUserRbacContext(targetUserId);
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Forbidden. Only a Super Administrator can modify roles of a Super Administrator.',
          });
        }
        if (Number(targetUser.is_demo || 0) === 1 || roleId === 'ROLE_DEMO_ADMIN') {
          return res.status(403).json({
            error: 'Demo accounts and demo roles have been permanently disabled.',
          });
        }

        const role = await db.queryOne<any>('SELECT * FROM roles WHERE id = ?', [roleId]);
        if (!role) {
          return res.status(404).json({ error: `Role not found: ${roleId}` });
        }
        if (Number(role.is_active ?? 1) !== 1) {
          return res.status(400).json({ error: 'Cannot assign an inactive role.' });
        }

        const rolePermRows = await db.queryAll<any>(
          `SELECT COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS pcode
           FROM role_permissions rp JOIN permissions p ON rp.permission_id = p.id
           WHERE rp.role_id = ? AND COALESCE(p.is_active, 1) = 1`,
          [roleId]
        );
        const rolePerms = rolePermRows.map((r) => String(r.pcode));
        const authCheck = evaluateRoleDelegationAuthority(actorCtx, roleId, rolePerms, 'ASSIGN');
        if (!authCheck.allowed) {
          return res.status(403).json({ error: authCheck.error || 'Delegation authority check failed.' });
        }

        let expiresAtSql: string | null = null;
        if (expiresAtRaw) {
          const parsed = new Date(expiresAtRaw);
          if (Number.isNaN(parsed.getTime())) {
            return res.status(400).json({ error: 'Invalid expiresAt timestamp.' });
          }
          expiresAtSql = toSqlDateTime(parsed);
        }

        const existingUr = await db.queryOne<any>(
          'SELECT * FROM user_roles WHERE user_id = ? AND role_id = ?',
          [targetUserId, roleId]
        );
        const nowSql = toSqlDateTime();

        if (existingUr) {
          await db.execute(
            `UPDATE user_roles
             SET is_active = 1, assigned_by = ?, assigned_at = ?, expires_at = ?, reason = ?
             WHERE user_id = ? AND role_id = ?`,
            [req.user.id, nowSql, expiresAtSql, reason, targetUserId, roleId]
          );
        } else {
          await db.execute(
            `INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at, expires_at, is_active, reason)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
            [`ur_${targetUserId}_${roleId}`, targetUserId, roleId, req.user.id, nowSql, expiresAtSql, reason]
          );
        }

        // Keep account_type aligned with active roles
        const activeRoleRows = await db.queryAll<any>(
          'SELECT role_id FROM user_roles WHERE user_id = ? AND COALESCE(is_active, 1) = 1',
          [targetUserId]
        );
        const nextType = resolveAccountTypeFromRoles(activeRoleRows.map((r) => String(r.role_id)));
        await db.execute('UPDATE users SET account_type = ?, updated_at = ? WHERE id = ?', [
          nextType,
          nowSql,
          targetUserId,
        ]);

        invalidateUserPermissionsCache(targetUserId);

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId,
          targetRoleId: roleId,
          action: 'USER_ROLE_ASSIGNED',
          module: 'roles',
          oldValue: existingUr ? { isActive: existingUr.is_active, expiresAt: existingUr.expires_at } : null,
          newValue: { roleId, isActive: true, expiresAt: expiresAtSql, accountType: nextType },
          reason,
        });

        res.json({ success: true, userId: targetUserId, roleId, expiresAt: expiresAtSql, accountType: nextType });
      } catch (err) {
        console.error('[AURUM-RBAC] Assign role failed:', err);
        res.status(500).json({ error: 'Failed to assign role.' });
      }
    }
  );

  // 11. Revoke role from user (granular delegation + prevents self-demotion & removing last active Super Admin)
  router.delete(
    '/admin/rbac/users/:id/roles/:roleId',
    requireAnyPermission([
      'roles.manage',
      'roles.assign_operational',
      'roles.assign_financial',
      'roles.assign_compliance',
      'roles.assign_administrative',
    ]),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id || '').trim();
        const roleId = String(req.params.roleId || '').trim();
        const reason = String(req.body?.reason || req.query?.reason || 'Role revoked by administrator').trim();

        if (!targetUserId || !/^[A-Za-z0-9_:-]{2,128}$/.test(targetUserId) || !roleId) {
          return res.status(400).json({ error: 'Valid user ID and roleId are required.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (targetUserId === req.user.id && roleId === 'ROLE_SUPER_ADMIN') {
          return res.status(403).json({ error: 'Self-demotion of ROLE_SUPER_ADMIN is strictly prohibited.' });
        }
        if (targetUserId === req.user.id && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'You cannot modify your own role assignments.' });
        }

        const targetUser = await db.queryOne<any>('SELECT id, deleted_at FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        const targetCtx = await resolveUserRbacContext(targetUserId);
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'Only a Super Administrator can revoke roles from a Super Administrator.' });
        }

        const rolePermRows = await db.queryAll<any>(
          `SELECT COALESCE(NULLIF(TRIM(p.permission_code), ''), p.code) AS pcode
           FROM role_permissions rp JOIN permissions p ON rp.permission_id = p.id
           WHERE rp.role_id = ? AND COALESCE(p.is_active, 1) = 1`,
          [roleId]
        );
        const authCheck = evaluateRoleDelegationAuthority(
          actorCtx,
          roleId,
          rolePermRows.map((r) => String(r.pcode)),
          'REVOKE'
        );
        if (!authCheck.allowed) {
          return res.status(403).json({ error: authCheck.error || 'Delegation authority check failed.' });
        }

        if (roleId === 'ROLE_SUPER_ADMIN') {
          const activeSupers = await db.queryAll<any>(
            `SELECT DISTINCT ur.user_id
             FROM user_roles ur
             JOIN users u ON ur.user_id = u.id
             WHERE ur.role_id = 'ROLE_SUPER_ADMIN'
               AND COALESCE(ur.is_active, 1) = 1
               AND u.status = 'ACTIVE'
               AND u.deleted_at IS NULL`
          );
          if (activeSupers.length <= 1 && activeSupers.some((r) => String(r.user_id) === targetUserId)) {
            return res.status(409).json({
              error: 'Cannot revoke the last remaining active ROLE_SUPER_ADMIN account.',
            });
          }
        }

        const existing = await db.queryOne<any>(
          'SELECT * FROM user_roles WHERE user_id = ? AND role_id = ?',
          [targetUserId, roleId]
        );
        if (!existing) {
          return res.status(404).json({ error: 'Role assignment not found.' });
        }

        const nowSql = toSqlDateTime();
        await db.execute(
          'UPDATE user_roles SET is_active = 0, reason = ? WHERE user_id = ? AND role_id = ?',
          [reason, targetUserId, roleId]
        );

        const activeRoleRows = await db.queryAll<any>(
          'SELECT role_id FROM user_roles WHERE user_id = ? AND COALESCE(is_active, 1) = 1',
          [targetUserId]
        );
        const nextType = resolveAccountTypeFromRoles(activeRoleRows.map((r) => String(r.role_id)));
        await db.execute('UPDATE users SET account_type = ?, updated_at = ? WHERE id = ?', [
          nextType,
          nowSql,
          targetUserId,
        ]);

        invalidateUserPermissionsCache(targetUserId);

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId,
          targetRoleId: roleId,
          action: 'USER_ROLE_REVOKED',
          module: 'roles',
          oldValue: { isActive: Number(existing.is_active ?? 1) === 1 },
          newValue: { isActive: false, accountType: nextType },
          reason,
        });

        res.json({ success: true, userId: targetUserId, roleId, accountType: nextType });
      } catch (err) {
        console.error('[AURUM-RBAC] Revoke role failed:', err);
        res.status(500).json({ error: 'Failed to revoke role.' });
      }
    }
  );

  // 12. Grant or set individual permission override (ALLOW / DENY)
  router.post(
    '/admin/rbac/users/:id/permissions',
    requirePermission('permissions.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id);
        const permissionKey = String(req.body?.permissionCode || req.body?.permissionId || '').trim();
        const effect = String(req.body?.effect || '').trim().toUpperCase();
        const reason = String(req.body?.reason || '').trim();
        const expiresAtRaw = req.body?.expiresAt ? String(req.body.expiresAt).trim() : null;

        if (!permissionKey || (effect !== 'ALLOW' && effect !== 'DENY')) {
          return res.status(400).json({ error: 'Valid permissionCode and effect (ALLOW or DENY) are required.' });
        }
        if (!reason || reason.length < 3) {
          return res.status(400).json({ error: 'Mandatory audit reason (min 3 chars) is required for permission overrides.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (targetUserId === req.user.id && effect === 'ALLOW') {
          return res.status(403).json({
            error: 'Self-escalation denied: you cannot grant yourself individual ALLOW permissions.',
          });
        }

        const perm = await db.queryOne<any>(
          `SELECT id, code, COALESCE(NULLIF(TRIM(permission_code), ''), code) AS pcode
           FROM permissions
           WHERE id = ? OR code = ? OR permission_code = ?`,
          [permissionKey, permissionKey, permissionKey]
        );
        if (!perm) {
          return res.status(404).json({ error: `Permission not found: ${permissionKey}` });
        }
        const canonicalCode = String(perm.pcode || perm.code);

        if (effect === 'ALLOW' && !actorCtx.isSuperAdmin && !actorCtx.permissionSet.has(canonicalCode)) {
          return res.status(403).json({
            error: `Delegation authority error: you cannot grant "${canonicalCode}" because you do not hold it.`,
          });
        }

        const targetUser = await db.queryOne<any>(
          'SELECT id, COALESCE(is_demo, 0) AS is_demo, deleted_at FROM users WHERE id = ?',
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        const targetCtx = await resolveUserRbacContext(targetUserId);
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Forbidden. Only a Super Administrator can alter overrides of a Super Administrator.',
          });
        }
        if (Number(targetUser.is_demo || 0) === 1 || canonicalCode === 'demo:sandbox_manage' || canonicalCode === 'demo.sandbox_manage') {
          return res.status(403).json({
            error: 'Demo accounts and demo permissions have been permanently disabled.',
          });
        }

        let expiresAtSql: string | null = null;
        if (expiresAtRaw) {
          const parsed = new Date(expiresAtRaw);
          if (Number.isNaN(parsed.getTime())) {
            return res.status(400).json({ error: 'Invalid expiresAt timestamp.' });
          }
          expiresAtSql = toSqlDateTime(parsed);
        }

        const existing = await db.queryOne<any>(
          'SELECT * FROM user_permissions WHERE user_id = ? AND permission_id = ?',
          [targetUserId, perm.id]
        );
        const nowSql = toSqlDateTime();
        let overrideId = existing?.id || generateId('up');

        if (existing) {
          await db.execute(
            `UPDATE user_permissions
             SET effect = ?, reason = ?, granted_by = ?, is_active = 1,
                 expires_at = ?, revoked_by = NULL, revoked_at = NULL, updated_at = ?
             WHERE id = ?`,
            [effect, reason, req.user.id, expiresAtSql, nowSql, overrideId]
          );
        } else {
          await db.execute(
            `INSERT INTO user_permissions (id, user_id, permission_id, effect, reason, granted_by, is_active, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            [overrideId, targetUserId, perm.id, effect, reason, req.user.id, expiresAtSql, nowSql, nowSql]
          );
        }

        invalidateUserPermissionsCache(targetUserId);

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId,
          action: effect === 'DENY' ? 'PERMISSION_OVERRIDE_DENY_SET' : 'PERMISSION_OVERRIDE_ALLOW_SET',
          module: 'permissions',
          permissionCode: canonicalCode,
          oldValue: existing ? { effect: existing.effect, isActive: existing.is_active } : null,
          newValue: { effect, expiresAt: expiresAtSql, isActive: true },
          reason,
        });

        res.json({
          success: true,
          override: {
            id: overrideId,
            userId: targetUserId,
            permissionId: perm.id,
            permissionCode: canonicalCode,
            effect,
            reason,
            expiresAt: expiresAtSql,
          },
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Set permission override failed:', err);
        res.status(500).json({ error: 'Failed to set permission override.' });
      }
    }
  );

  // 13. Revoke individual permission override
  router.delete(
    '/admin/rbac/users/:id/permissions/:permissionKey',
    requirePermission('permissions.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id);
        const permissionKey = String(req.params.permissionKey);
        const reason = String(req.body?.reason || req.query?.reason || 'Override revoked by administrator').trim();

        const perm = await db.queryOne<any>(
          `SELECT id, code, COALESCE(NULLIF(TRIM(permission_code), ''), code) AS pcode
           FROM permissions WHERE id = ? OR code = ? OR permission_code = ?`,
          [permissionKey, permissionKey, permissionKey]
        );
        if (!perm) {
          return res.status(404).json({ error: 'Permission not found.' });
        }

        const existing = await db.queryOne<any>(
          'SELECT * FROM user_permissions WHERE user_id = ? AND permission_id = ?',
          [targetUserId, perm.id]
        );
        if (!existing) {
          return res.status(404).json({ error: 'Override not found.' });
        }

        const nowSql = toSqlDateTime();
        await db.execute(
          `UPDATE user_permissions
           SET is_active = 0, revoked_by = ?, revoked_at = ?, updated_at = ?
           WHERE id = ?`,
          [req.user.id, nowSql, nowSql, existing.id]
        );

        invalidateUserPermissionsCache(targetUserId);

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId,
          action: 'PERMISSION_OVERRIDE_REVOKED',
          module: 'permissions',
          permissionCode: String(perm.pcode || perm.code),
          oldValue: { effect: existing.effect, isActive: Number(existing.is_active ?? 1) === 1 },
          newValue: { isActive: false },
          reason,
        });

        res.json({ success: true, userId: targetUserId, permissionCode: String(perm.pcode || perm.code) });
      } catch (err) {
        console.error('[AURUM-RBAC] Revoke override failed:', err);
        res.status(500).json({ error: 'Failed to revoke permission override.' });
      }
    }
  );

  // 14. RBAC & Admin Permission Audit History
  router.get(
    '/admin/rbac/audit-logs',
    requireAnyPermission(['audit_logs.view', 'roles.view', 'permissions.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));
        const moduleFilter = String(req.query.module || '').trim();
        const targetUserFilter = String(req.query.targetUserId || '').trim();

        const conditions: string[] = ['1=1'];
        const params: any[] = [];
        if (moduleFilter) {
          conditions.push('aal.module = ?');
          params.push(moduleFilter);
        }
        if (targetUserFilter) {
          conditions.push('aal.target_user_id = ?');
          params.push(targetUserFilter);
        }
        params.push(limit);

        const logs = await db.queryAll<any>(
          `SELECT aal.*,
                  actor.email AS actor_email,
                  target.email AS target_email
           FROM admin_audit_logs aal
           LEFT JOIN users actor ON aal.actor_user_id = actor.id
           LEFT JOIN users target ON aal.target_user_id = target.id
           WHERE ${conditions.join(' AND ')}
           ORDER BY aal.created_at DESC
           LIMIT ?`,
          params
        );

        res.json({ logs });
      } catch (err) {
        console.error('[AURUM-RBAC] Query admin audit logs failed:', err);
        res.status(500).json({ error: 'Failed to load RBAC audit logs.' });
      }
    }
  );

  // ============================================================================
  // DEPARTMENTAL ORGANIZATION & ACCESS ASSIGNMENTS
  // ============================================================================

  // 15. List all departments with staff counts & designated manager details
  router.get(
    '/admin/rbac/departments',
    requireAnyPermission(['departments.view', 'departments.manage', 'departments.assign', 'roles.view', 'users.view']),
    async (_req: AuthAwareRequest, res: Response) => {
      try {
        const rows = await db.queryAll<any>(
          `SELECT d.*,
                  m.email AS manager_email,
                  mp.first_name AS manager_first_name,
                  mp.last_name AS manager_last_name,
                  (SELECT COUNT(*)
                   FROM user_profiles up
                   JOIN users u ON up.user_id = u.id
                   WHERE up.department_id = d.id AND u.status = 'ACTIVE' AND u.deleted_at IS NULL) AS member_count
           FROM departments d
           LEFT JOIN users m ON d.manager_user_id = m.id
           LEFT JOIN user_profiles mp ON m.id = mp.user_id
           ORDER BY COALESCE(d.is_system, 0) DESC, d.name ASC`
        );

        res.json({
          departments: rows.map((d) => ({
            id: String(d.id),
            code: String(d.code),
            name: String(d.name),
            nameFr: d.name_fr ? String(d.name_fr) : null,
            nameEn: d.name_en ? String(d.name_en) : null,
            nameLn: d.name_ln ? String(d.name_ln) : null,
            description: d.description || '',
            descriptionFr: d.description_fr || '',
            descriptionEn: d.description_en || '',
            managerUserId: d.manager_user_id ? String(d.manager_user_id) : null,
            managerEmail: d.manager_email ? String(d.manager_email) : null,
            managerName:
              `${d.manager_first_name || ''} ${d.manager_last_name || ''}`.trim() ||
              (d.manager_email ? String(d.manager_email) : null),
            isSystem: Number(d.is_system || 0) === 1,
            isActive: Number(d.is_active ?? 1) === 1,
            memberCount: Number(d.member_count || 0),
            createdAt: d.created_at,
            updatedAt: d.updated_at,
          })),
        });
      } catch (err) {
        console.error('[AURUM-RBAC] List departments failed:', err);
        res.status(500).json({ error: 'Failed to load departments.' });
      }
    }
  );

  // 15b. Department assignment & supervisor change history
  router.get(
    '/admin/rbac/departments/history',
    requireAnyPermission(['departments.view', 'departments.manage', 'departments.assign', 'audit_logs.view', 'users.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));
        const userIdFilter = String(req.query.userId || '').trim();
        const deptIdFilter = String(req.query.departmentId || '').trim();

        const conditions: string[] = ['1=1'];
        const params: any[] = [];
        if (userIdFilter) {
          conditions.push('h.user_id = ?');
          params.push(userIdFilter);
        }
        if (deptIdFilter) {
          conditions.push('(h.new_department_id = ? OR h.previous_department_id = ?)');
          params.push(deptIdFilter, deptIdFilter);
        }
        params.push(limit);

        const rows = await db.queryAll<any>(
          `SELECT h.*,
                  u.email AS user_email,
                  up.first_name AS user_first_name,
                  up.last_name AS user_last_name,
                  actor.email AS assigned_by_email,
                  pd.code AS prev_dept_code, pd.name AS prev_dept_name, pd.name_fr AS prev_dept_name_fr, pd.name_en AS prev_dept_name_en,
                  nd.code AS new_dept_code, nd.name AS new_dept_name, nd.name_fr AS new_dept_name_fr, nd.name_en AS new_dept_name_en,
                  ps.email AS prev_supervisor_email,
                  ns.email AS new_supervisor_email
           FROM department_assignment_history h
           LEFT JOIN users u ON h.user_id = u.id
           LEFT JOIN user_profiles up ON u.id = up.user_id
           LEFT JOIN users actor ON h.assigned_by = actor.id
           LEFT JOIN departments pd ON h.previous_department_id = pd.id
           LEFT JOIN departments nd ON h.new_department_id = nd.id
           LEFT JOIN users ps ON h.previous_supervisor_user_id = ps.id
           LEFT JOIN users ns ON h.new_supervisor_user_id = ns.id
           WHERE ${conditions.join(' AND ')}
           ORDER BY h.created_at DESC
           LIMIT ?`,
          params
        );

        res.json({
          history: rows.map((r) => ({
            id: String(r.id),
            userId: String(r.user_id),
            userEmail: r.user_email ? String(r.user_email) : String(r.user_id),
            userName:
              `${r.user_first_name || ''} ${r.user_last_name || ''}`.trim() ||
              (r.user_email ? String(r.user_email) : String(r.user_id)),
            previousDepartmentId: r.previous_department_id ? String(r.previous_department_id) : null,
            previousDepartmentCode: r.prev_dept_code ? String(r.prev_dept_code) : null,
            previousDepartmentName: r.prev_dept_name ? String(r.prev_dept_name) : null,
            previousDepartmentNameFr: r.prev_dept_name_fr ? String(r.prev_dept_name_fr) : null,
            previousDepartmentNameEn: r.prev_dept_name_en ? String(r.prev_dept_name_en) : null,
            newDepartmentId: r.new_department_id ? String(r.new_department_id) : null,
            newDepartmentCode: r.new_dept_code ? String(r.new_dept_code) : null,
            newDepartmentName: r.new_dept_name ? String(r.new_dept_name) : null,
            newDepartmentNameFr: r.new_dept_name_fr ? String(r.new_dept_name_fr) : null,
            newDepartmentNameEn: r.new_dept_name_en ? String(r.new_dept_name_en) : null,
            previousSupervisorUserId: r.previous_supervisor_user_id ? String(r.previous_supervisor_user_id) : null,
            previousSupervisorEmail: r.prev_supervisor_email ? String(r.prev_supervisor_email) : null,
            newSupervisorUserId: r.new_supervisor_user_id ? String(r.new_supervisor_user_id) : null,
            newSupervisorEmail: r.new_supervisor_email ? String(r.new_supervisor_email) : null,
            assignedBy: String(r.assigned_by),
            assignedByEmail: r.assigned_by_email ? String(r.assigned_by_email) : String(r.assigned_by),
            reason: r.reason ? String(r.reason) : '',
            createdAt: r.created_at,
          })),
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Get department history failed:', err);
        res.status(500).json({ error: 'Failed to load department assignment history.' });
      }
    }
  );

  // 16. Create a new department
  router.post(
    '/admin/rbac/departments',
    requirePermission('departments.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const rawCode = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
        const name = String(req.body?.name || req.body?.nameEn || req.body?.nameFr || '').trim();
        const nameFr = String(req.body?.nameFr || name).trim();
        const nameEn = String(req.body?.nameEn || name).trim();
        const nameLn = String(req.body?.nameLn || name).trim();
        const description = String(req.body?.description || '').trim();
        const descriptionFr = String(req.body?.descriptionFr || description).trim();
        const descriptionEn = String(req.body?.descriptionEn || description).trim();
        const managerUserId = req.body?.managerUserId ? String(req.body.managerUserId).trim() : null;
        const reason = String(req.body?.reason || 'Department created').trim();

        if (!rawCode || rawCode.length < 2 || !name || name.length < 2) {
          return res.status(400).json({ error: 'Valid department code and name are required.' });
        }

        const existing = await db.queryOne<any>(
          'SELECT id FROM departments WHERE code = ? OR name = ?',
          [rawCode, name]
        );
        if (existing) {
          return res.status(409).json({ error: 'A department with this code or name already exists.' });
        }

        if (managerUserId) {
          const mgr = await db.queryOne<any>(
            "SELECT id, COALESCE(is_demo, 0) AS is_demo, status, deleted_at FROM users WHERE id = ?",
            [managerUserId]
          );
          if (!mgr || mgr.deleted_at || mgr.status !== 'ACTIVE') {
            return res.status(400).json({ error: 'Designated department manager must be an active user.' });
          }
          if (Number(mgr.is_demo || 0) === 1) {
            return res.status(403).json({ error: 'Demo accounts cannot manage live organizational departments.' });
          }
        }

        const deptId = `DEPT_${rawCode}`;
        const nowSql = toSqlDateTime();
        await db.execute(
          `INSERT INTO departments (
             id, code, name, name_fr, name_en, name_ln, description, description_fr, description_en,
             manager_user_id, is_system, is_active, created_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
          [deptId, rawCode, name, nameFr, nameEn, nameLn, description || null, descriptionFr || null, descriptionEn || null, managerUserId, nowSql, nowSql]
        );

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId: managerUserId,
          action: 'DEPARTMENT_CREATED',
          module: 'departments',
          newValue: { deptId, code: rawCode, name, nameFr, nameEn, managerUserId },
          reason,
        });
        await logAudit(req.user.id, 'DEPARTMENT_CREATED', 'DEPARTMENT', deptId, {
          code: rawCode,
          name,
          managerUserId,
        });

        res.status(201).json({
          success: true,
          department: {
            id: deptId,
            code: rawCode,
            name,
            nameFr,
            nameEn,
            nameLn,
            description,
            managerUserId,
            isSystem: false,
            isActive: true,
          },
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Create department failed:', err);
        res.status(500).json({ error: 'Failed to create department.' });
      }
    }
  );

  // 17. Update department (rename, toggle active status, designate manager)
  router.patch(
    '/admin/rbac/departments/:id',
    requirePermission('departments.manage'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const deptId = String(req.params.id);
        const existing = await db.queryOne<any>('SELECT * FROM departments WHERE id = ?', [deptId]);
        if (!existing) {
          return res.status(404).json({ error: 'Department not found.' });
        }

        const newName = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
        const newNameFr = req.body?.nameFr !== undefined ? String(req.body.nameFr).trim() : existing.name_fr;
        const newNameEn = req.body?.nameEn !== undefined ? String(req.body.nameEn).trim() : existing.name_en;
        const newNameLn = req.body?.nameLn !== undefined ? String(req.body.nameLn).trim() : existing.name_ln;
        const newDesc = req.body?.description !== undefined ? String(req.body.description).trim() : existing.description;
        const newDescFr = req.body?.descriptionFr !== undefined ? String(req.body.descriptionFr).trim() : existing.description_fr;
        const newDescEn = req.body?.descriptionEn !== undefined ? String(req.body.descriptionEn).trim() : existing.description_en;
        const hasMgrField = Object.prototype.hasOwnProperty.call(req.body || {}, 'managerUserId');
        const newManagerId = hasMgrField
          ? (req.body.managerUserId ? String(req.body.managerUserId).trim() : null)
          : existing.manager_user_id;
        const newActive =
          typeof req.body?.isActive === 'boolean' ? (req.body.isActive ? 1 : 0) : Number(existing.is_active ?? 1);
        const reason = String(req.body?.reason || 'Department updated').trim();

        if (!newName || newName.length < 2) {
          return res.status(400).json({ error: 'Department name must be at least 2 characters.' });
        }

        if (newManagerId) {
          const mgr = await db.queryOne<any>(
            'SELECT id, COALESCE(is_demo, 0) AS is_demo, status, deleted_at FROM users WHERE id = ?',
            [newManagerId]
          );
          if (!mgr || mgr.deleted_at || mgr.status !== 'ACTIVE') {
            return res.status(400).json({ error: 'Designated manager must be an active user.' });
          }
          if (Number(mgr.is_demo || 0) === 1) {
            return res.status(403).json({ error: 'Demo accounts cannot be designated as department managers.' });
          }
        }

        const nowSql = toSqlDateTime();
        await db.execute(
          `UPDATE departments
           SET name = ?, name_fr = ?, name_en = ?, name_ln = ?,
               description = ?, description_fr = ?, description_en = ?,
               manager_user_id = ?, is_active = ?, updated_at = ?
           WHERE id = ?`,
          [newName, newNameFr, newNameEn, newNameLn, newDesc, newDescFr, newDescEn, newManagerId, newActive, nowSql, deptId]
        );

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId: newManagerId,
          action:
            newActive !== Number(existing.is_active ?? 1)
              ? newActive === 1
                ? 'DEPARTMENT_ACTIVATED'
                : 'DEPARTMENT_DEACTIVATED'
              : 'DEPARTMENT_UPDATED',
          module: 'departments',
          oldValue: {
            name: existing.name,
            nameFr: existing.name_fr,
            nameEn: existing.name_en,
            managerUserId: existing.manager_user_id,
            isActive: Number(existing.is_active ?? 1) === 1,
          },
          newValue: {
            name: newName,
            nameFr: newNameFr,
            nameEn: newNameEn,
            managerUserId: newManagerId,
            isActive: newActive === 1,
          },
          reason,
        });

        await logAudit(req.user.id, 'DEPARTMENT_UPDATED', 'DEPARTMENT', deptId, {
          name: newName,
          managerUserId: newManagerId,
          isActive: newActive === 1,
        });

        res.json({
          success: true,
          department: {
            id: deptId,
            code: existing.code,
            name: newName,
            nameFr: newNameFr,
            nameEn: newNameEn,
            nameLn: newNameLn,
            description: newDesc,
            managerUserId: newManagerId,
            isActive: newActive === 1,
          },
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Update department failed:', err);
        res.status(500).json({ error: 'Failed to update department.' });
      }
    }
  );

  // 18. View members & access assignments within a department
  router.get(
    '/admin/rbac/departments/:id/members',
    requireAnyPermission(['departments.view', 'users.view', 'roles.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const deptId = String(req.params.id);
        const dept = await db.queryOne<any>('SELECT * FROM departments WHERE id = ?', [deptId]);
        if (!dept) {
          return res.status(404).json({ error: 'Department not found.' });
        }

        const members = await db.queryAll<any>(
          `SELECT u.id, u.email, u.status, COALESCE(u.is_demo, 0) AS is_demo,
                  up.first_name, up.last_name, up.city, up.supervisor_user_id, up.department_assigned_at,
                  sup.email AS supervisor_email
           FROM user_profiles up
           JOIN users u ON up.user_id = u.id
           LEFT JOIN users sup ON up.supervisor_user_id = sup.id
           WHERE up.department_id = ? AND u.deleted_at IS NULL
           ORDER BY u.email ASC`,
          [deptId]
        );

        const roleRows = await db.queryAll<any>(
          `SELECT ur.user_id, ur.role_id, COALESCE(r.role_name, r.name) AS role_name
           FROM user_roles ur
           JOIN roles r ON ur.role_id = r.id
           WHERE COALESCE(ur.is_active, 1) = 1 AND COALESCE(r.is_active, 1) = 1`
        );
        const rolesMap = new Map<string, Array<{ roleId: string; roleName: string }>>();
        for (const r of roleRows) {
          const uid = String(r.user_id);
          if (!rolesMap.has(uid)) rolesMap.set(uid, []);
          rolesMap.get(uid)!.push({ roleId: String(r.role_id), roleName: String(r.role_name) });
        }

        res.json({
          department: {
            id: String(dept.id),
            code: String(dept.code),
            name: String(dept.name),
            nameFr: dept.name_fr || null,
            nameEn: dept.name_en || null,
            isActive: Number(dept.is_active ?? 1) === 1,
            managerUserId: dept.manager_user_id || null,
          },
          members: members.map((m) => ({
            id: String(m.id),
            email: String(m.email),
            fullName: `${m.first_name || ''} ${m.last_name || ''}`.trim() || String(m.email),
            status: String(m.status),
            isManager: dept.manager_user_id === m.id,
            supervisorUserId: m.supervisor_user_id || null,
            supervisorEmail: m.supervisor_email || null,
            assignedAt: m.department_assigned_at || null,
            roles: rolesMap.get(String(m.id)) || [],
          })),
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Get department members failed:', err);
        res.status(500).json({ error: 'Failed to load department members.' });
      }
    }
  );

  // 19. Assign or clear a user's department & supervisor (blocks unauthorized self-modification)
  router.post(
    '/admin/rbac/users/:id/department',
    requireAnyPermission(['departments.assign', 'departments.manage']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id);
        const departmentId = req.body?.departmentId ? String(req.body.departmentId).trim() : null;
        const supervisorUserId = req.body?.supervisorUserId ? String(req.body.supervisorUserId).trim() : null;
        const reason = String(req.body?.reason || '').trim();

        if (!reason || reason.length < 3) {
          return res.status(400).json({ error: 'A clear audit reason (min 3 characters) is required for department assignment.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        if (targetUserId === req.user.id && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Self-modification denied: you cannot alter your own organizational department or privilege scope.',
          });
        }

        const targetUser = await db.queryOne<any>(
          'SELECT id, email, COALESCE(is_demo, 0) AS is_demo, deleted_at FROM users WHERE id = ?',
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        const targetCtx = await resolveUserRbacContext(targetUserId);
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Forbidden. Only a Super Administrator can alter department assignments of a Super Administrator.',
          });
        }
        if (Number(targetUser.is_demo || 0) === 1) {
          return res.status(403).json({
            error: 'Demo accounts have been permanently disabled.',
          });
        }

        if (departmentId) {
          const dept = await db.queryOne<any>('SELECT * FROM departments WHERE id = ?', [departmentId]);
          if (!dept) {
            return res.status(404).json({ error: `Department not found: ${departmentId}` });
          }
          if (Number(dept.is_active ?? 1) !== 1) {
            return res.status(400).json({ error: 'Cannot assign staff to an inactive department.' });
          }
        }

        if (supervisorUserId) {
          if (supervisorUserId === targetUserId) {
            return res.status(400).json({ error: 'A staff member cannot be their own supervisor.' });
          }
          const sup = await db.queryOne<any>(
            'SELECT id, status, deleted_at FROM users WHERE id = ?',
            [supervisorUserId]
          );
          if (!sup || sup.deleted_at || sup.status !== 'ACTIVE') {
            return res.status(400).json({ error: 'Designated supervisor must be an active user.' });
          }
        }

        const prevProfile = await db.queryOne<any>(
          'SELECT user_id, department_id, supervisor_user_id FROM user_profiles WHERE user_id = ?',
          [targetUserId]
        );
        const nowSql = toSqlDateTime();

        if (prevProfile) {
          await db.execute(
            `UPDATE user_profiles
             SET department_id = ?, supervisor_user_id = ?, department_assigned_at = ?, department_assigned_by = ?
             WHERE user_id = ?`,
            [departmentId, supervisorUserId, departmentId ? nowSql : null, departmentId ? req.user.id : null, targetUserId]
          );
        } else {
          await db.execute(
            `INSERT INTO user_profiles (
               user_id, first_name, last_name, country_code, city, preferred_currency,
               department_id, supervisor_user_id, department_assigned_at, department_assigned_by
             )
             VALUES (?, '', '', 'CD', 'Kinshasa', 'USD', ?, ?, ?, ?)`,
            [targetUserId, departmentId, supervisorUserId, departmentId ? nowSql : null, departmentId ? req.user.id : null]
          );
        }

        await db.execute(
          `INSERT INTO department_assignment_history (
             id, user_id, previous_department_id, new_department_id,
             previous_supervisor_user_id, new_supervisor_user_id, assigned_by, reason, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            generateId('dah'),
            targetUserId,
            prevProfile?.department_id || null,
            departmentId,
            prevProfile?.supervisor_user_id || null,
            supervisorUserId,
            req.user.id,
            reason,
            nowSql,
          ]
        );

        invalidateUserPermissionsCache(targetUserId);

        await recordAdminRbacAudit({
          req,
          actorUserId: req.user.id,
          targetUserId,
          action: departmentId ? 'USER_DEPARTMENT_ASSIGNED' : 'USER_DEPARTMENT_CLEARED',
          module: 'departments',
          oldValue: prevProfile
            ? { departmentId: prevProfile.department_id, supervisorUserId: prevProfile.supervisor_user_id }
            : null,
          newValue: { departmentId, supervisorUserId },
          reason,
        });

        await logAudit(req.user.id, departmentId ? 'USER_DEPARTMENT_ASSIGNED' : 'USER_DEPARTMENT_CLEARED', 'USER', targetUserId, {
          departmentId,
          supervisorUserId,
          reason,
        });

        res.json({
          success: true,
          userId: targetUserId,
          departmentId,
          supervisorUserId,
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Assign department failed:', err);
        res.status(500).json({ error: 'Failed to assign user department.' });
      }
    }
  );

  // 20. Update User Profile Attributes (strict allowlist + mass-assignment protection)
  router.patch(
    '/admin/rbac/users/:id',
    requirePermission('users.update'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id || '').trim();
        if (!targetUserId || !/^[A-Za-z0-9_:-]{2,128}$/.test(targetUserId)) {
          return res.status(400).json({ error: 'Invalid target user ID.' });
        }

        const bodyObj = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
        if (!bodyObj) {
          return res.status(400).json({ error: 'Request body must be a JSON object.' });
        }

        const ALLOWED_UPDATE_FIELDS = new Set([
          'firstName',
          'lastName',
          'phoneNumber',
          'city',
          'countryCode',
          'preferredLanguage',
          'reason',
        ]);
        const PROTECTED_MASS_ASSIGN_FIELDS = new Set([
          'id',
          'userId',
          'user_id',
          'email',
          'password',
          'passwordHash',
          'password_hash',
          'accountType',
          'account_type',
          'status',
          'isDemo',
          'is_demo',
          'isSuperAdmin',
          'is_super_admin',
          'roles',
          'roleIds',
          'permissions',
          'createdBy',
          'created_by',
          'emailVerified',
          'emailVerifiedAt',
          'email_verified_at',
          'phoneVerified',
          'phoneVerifiedAt',
          'phone_verified_at',
          'mustRotatePassword',
          'must_rotate_password',
          'failedLoginAttempts',
          'failed_login_attempts',
          'lockedUntil',
          'locked_until',
          'googleSub',
          'google_sub',
          'authProvider',
          'auth_provider',
        ]);

        const bodyKeys = Object.keys(bodyObj);
        const attemptedProtected = bodyKeys.filter((k) => PROTECTED_MASS_ASSIGN_FIELDS.has(k));
        if (attemptedProtected.length > 0) {
          await recordAdminRbacAudit({
            req,
            actorUserId: req.user.id,
            targetUserId,
            action: 'USER_MASS_ASSIGNMENT_BLOCKED',
            module: 'users',
            newValue: { attemptedProtectedFields: attemptedProtected },
            reason: 'Rejected protected field modification via profile update',
          }).catch(() => {});
          return res.status(403).json({
            error: `Forbidden. Protected account fields cannot be modified via profile update: ${attemptedProtected.join(', ')}`,
          });
        }
        const unsupportedKeys = bodyKeys.filter((k) => !ALLOWED_UPDATE_FIELDS.has(k));
        if (unsupportedKeys.length > 0) {
          return res.status(400).json({
            error: `Unsupported fields in profile update: ${unsupportedKeys.join(', ')}`,
          });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        const targetCtx = await resolveUserRbacContext(targetUserId);
        const targetUser = await db.queryOne<any>(
          `SELECT u.id, u.email, u.phone_number, u.status, COALESCE(u.account_type, 'MEMBER') AS account_type,
                  COALESCE(u.is_demo, 0) AS is_demo, u.deleted_at,
                  up.first_name, up.last_name, up.city, up.country_code, up.preferred_language
           FROM users u
           LEFT JOIN user_profiles up ON u.id = up.user_id
           WHERE u.id = ?`,
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        if (Number(targetUser.is_demo || 0) === 1) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'Forbidden. Only a Super Administrator can edit another Super Administrator profile.' });
        }
        const isTargetAdmin =
          String(targetUser.account_type || '').toUpperCase() === 'ADMINISTRATOR' ||
          targetCtx.activeRoleIds.includes('ROLE_ADMIN') ||
          targetCtx.activeRoleIds.includes('ROLE_SUPER_ADMIN');
        if (
          isTargetAdmin &&
          !actorCtx.isSuperAdmin &&
          !actorCtx.permissionSet.has('users.create_admin') &&
          !actorCtx.permissionSet.has('roles.assign_administrative')
        ) {
          return res.status(403).json({
            error: 'Forbidden. Administrative profile modifications require administrative delegation authority.',
          });
        }

        const firstName =
          req.body?.firstName !== undefined ? String(req.body.firstName).trim().slice(0, 100) : String(targetUser.first_name || '');
        const lastName =
          req.body?.lastName !== undefined ? String(req.body.lastName).trim().slice(0, 100) : String(targetUser.last_name || '');
        const phoneNumber =
          req.body?.phoneNumber !== undefined ? String(req.body.phoneNumber).trim().slice(0, 32) : String(targetUser.phone_number || '');
        const city =
          req.body?.city !== undefined ? String(req.body.city).trim().slice(0, 100) : String(targetUser.city || MARKET_CONFIG.launchCity);
        const countryCode =
          req.body?.countryCode !== undefined
            ? String(req.body.countryCode).trim().toUpperCase().slice(0, 8)
            : String(targetUser.country_code || MARKET_CONFIG.countryCode);
        if (req.body?.preferredLanguage !== undefined && !normalizeServerLanguage(req.body.preferredLanguage)) {
          return res.status(400).json({ error: 'preferredLanguage must be fr, ln, or en.' });
        }
        const preferredLanguage =
          req.body?.preferredLanguage !== undefined
            ? normalizeServerLanguage(req.body.preferredLanguage) || MARKET_CONFIG.defaultLanguage
            : normalizeServerLanguage(targetUser.preferred_language) || MARKET_CONFIG.defaultLanguage;
        const reason = String(req.body?.reason || 'Administrative profile update').trim();

        if (!firstName || !lastName || !phoneNumber || phoneNumber.length < 6) {
          return res.status(400).json({ error: 'firstName, lastName, and valid phoneNumber cannot be empty.' });
        }
        if (!/^[A-Z]{2,4}$/.test(countryCode)) {
          return res.status(400).json({ error: 'countryCode must be a valid ISO country code (e.g. CD, RW).' });
        }

        if (phoneNumber !== targetUser.phone_number) {
          const phoneDup = await db.queryOne<any>(
            'SELECT id FROM users WHERE phone_number = ? AND id != ?',
            [phoneNumber, targetUserId]
          );
          if (phoneDup) {
            return res.status(409).json({ error: 'Another user already uses that phone number.' });
          }
        }

        const nowSql = toSqlDateTime();
        await db.transaction(async (trx) => {
          await trx.execute('UPDATE users SET phone_number = ?, updated_at = ? WHERE id = ?', [
            phoneNumber,
            nowSql,
            targetUserId,
          ]);
          const existingProfile = await trx.queryOne<any>(
            'SELECT user_id FROM user_profiles WHERE user_id = ?',
            [targetUserId]
          );
          if (existingProfile) {
            await trx.execute(
              `UPDATE user_profiles
               SET first_name = ?, last_name = ?, city = ?, country_code = ?, preferred_language = ?
               WHERE user_id = ?`,
              [firstName, lastName, city, countryCode, preferredLanguage, targetUserId]
            );
          } else {
            await trx.execute(
              `INSERT INTO user_profiles (user_id, first_name, last_name, city, country_code, preferred_language, preferred_currency)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [targetUserId, firstName, lastName, city, countryCode, preferredLanguage, MARKET_CONFIG.primaryCurrency]
            );
          }

          await recordAdminRbacAudit({
            req,
            actorUserId: req.user.id,
            targetUserId,
            action: 'USER_PROFILE_UPDATED',
            module: 'users',
            oldValue: {
              firstName: targetUser.first_name,
              lastName: targetUser.last_name,
              phoneNumber: targetUser.phone_number,
              city: targetUser.city,
              countryCode: targetUser.country_code,
              preferredLanguage: targetUser.preferred_language,
            },
            newValue: { firstName, lastName, phoneNumber, city, countryCode, preferredLanguage },
            reason,
            executor: trx,
            skipMirrorAudit: true,
          });
        });

        await logAudit(req.user.id, 'USER_PROFILE_UPDATED', 'USER', targetUserId, {
          firstName,
          lastName,
          phoneNumber,
          city,
          countryCode,
          preferredLanguage,
          reason,
        }).catch(() => {});

        res.json({
          success: true,
          user: {
            id: targetUserId,
            firstName,
            lastName,
            fullName: `${firstName} ${lastName}`,
            phoneNumber,
            city,
            countryCode,
            preferredLanguage,
          },
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Update user profile failed:', err);
        res.status(500).json({ error: 'Failed to update user profile.' });
      }
    }
  );

  // 21. Update User Account Status (ACTIVE | SUSPENDED | DEACTIVATED) & Immediately Revoke Sessions
  router.patch(
    '/admin/rbac/users/:id/status',
    requirePermission('users.suspend'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id || '').trim();
        const status = String(req.body?.status || '').trim().toUpperCase();
        const reason = String(req.body?.reason || '').trim();

        if (!targetUserId || !/^[A-Za-z0-9_:-]{2,128}$/.test(targetUserId)) {
          return res.status(400).json({ error: 'Invalid target user ID.' });
        }
        if (!['ACTIVE', 'SUSPENDED', 'DEACTIVATED'].includes(status)) {
          return res.status(400).json({ error: 'status must be ACTIVE, SUSPENDED, or DEACTIVATED.' });
        }
        if (!reason || reason.length < 3) {
          return res.status(400).json({ error: 'Mandatory audit reason (min 3 characters) is required for status changes.' });
        }
        if (targetUserId === req.user.id) {
          return res.status(403).json({ error: 'Self-modification denied: you cannot suspend or deactivate your own account.' });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        const targetCtx = await resolveUserRbacContext(targetUserId);
        const targetUser = await db.queryOne<any>(
          `SELECT id, email, status, COALESCE(account_type, 'MEMBER') AS account_type,
                  COALESCE(is_demo, 0) AS is_demo, deleted_at
           FROM users WHERE id = ?`,
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        if (Number(targetUser.is_demo || 0) === 1) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({ error: 'Forbidden. Only a Super Administrator can alter another Super Administrator status.' });
        }
        const isTargetAdmin =
          String(targetUser.account_type || '').toUpperCase() === 'ADMINISTRATOR' ||
          targetCtx.activeRoleIds.includes('ROLE_ADMIN') ||
          targetCtx.activeRoleIds.includes('ROLE_SUPER_ADMIN');
        if (
          isTargetAdmin &&
          !actorCtx.isSuperAdmin &&
          !actorCtx.permissionSet.has('users.create_admin') &&
          !actorCtx.permissionSet.has('roles.assign_administrative')
        ) {
          return res.status(403).json({
            error: 'Forbidden. Altering an Administrator account status requires administrative delegation authority.',
          });
        }

        if (status !== 'ACTIVE' && targetCtx.isSuperAdmin) {
          const activeSupers = await db.queryAll<any>(
            `SELECT DISTINCT ur.user_id
             FROM user_roles ur
             JOIN users u ON ur.user_id = u.id
             WHERE ur.role_id = 'ROLE_SUPER_ADMIN'
               AND COALESCE(ur.is_active, 1) = 1
               AND u.status = 'ACTIVE'
               AND u.deleted_at IS NULL`
          );
          if (activeSupers.length <= 1 && activeSupers.some((r) => String(r.user_id) === targetUserId)) {
            return res.status(409).json({ error: 'Cannot suspend or deactivate the last remaining active Super Administrator.' });
          }
        }

        const nowSql = toSqlDateTime();
        await db.transaction(async (trx) => {
          await trx.execute('UPDATE users SET status = ?, updated_at = ? WHERE id = ?', [
            status,
            nowSql,
            targetUserId,
          ]);
          if (status !== 'ACTIVE') {
            await trx.execute('UPDATE login_sessions SET is_revoked = 1 WHERE user_id = ?', [targetUserId]);
          }
          await recordAdminRbacAudit({
            req,
            actorUserId: req.user.id,
            targetUserId,
            action: `USER_STATUS_${status}`,
            module: 'users',
            oldValue: { status: targetUser.status },
            newValue: { status, sessionsRevoked: status !== 'ACTIVE' },
            reason,
            executor: trx,
            skipMirrorAudit: true,
          });
        });

        invalidateUserPermissionsCache(targetUserId);

        await logAudit(req.user.id, `USER_STATUS_${status}`, 'USER', targetUserId, {
          previousStatus: targetUser.status,
          status,
          sessionsRevoked: status !== 'ACTIVE',
          reason,
        }).catch(() => {});

        res.json({
          success: true,
          userId: targetUserId,
          status,
          sessionsRevoked: status !== 'ACTIVE',
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Update user status failed:', err);
        res.status(500).json({ error: 'Failed to update account status.' });
      }
    }
  );

  // 21b. Admin-Initiated Password Reset (Issues Hashed Single-Use Reset Token Without Returning Token or Hash)
  router.post(
    '/admin/rbac/users/:id/initiate-password-reset',
    requirePermission('users.update'),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id || '').trim();
        const reason = String(req.body?.reason || '').trim();

        if (!targetUserId || !/^[A-Za-z0-9_:-]{2,128}$/.test(targetUserId)) {
          return res.status(400).json({ error: 'Invalid target user ID.' });
        }
        if (!reason || reason.length < 3) {
          return res.status(400).json({
            error: 'Mandatory audit reason (min 3 characters) is required to initiate a password reset.',
          });
        }
        if (targetUserId === req.user.id) {
          return res.status(403).json({
            error: 'Use your personal Change Password flow to update your own credentials.',
          });
        }

        const actorCtx = await resolveUserRbacContext(req.user.id);
        const targetCtx = await resolveUserRbacContext(targetUserId);
        const targetUser = await db.queryOne<any>(
          `SELECT id, email, status, COALESCE(account_type, 'MEMBER') AS account_type,
                  COALESCE(is_demo, 0) AS is_demo, deleted_at
           FROM users WHERE id = ?`,
          [targetUserId]
        );
        if (!targetUser || targetUser.deleted_at) {
          return res.status(404).json({ error: 'Target user not found.' });
        }
        if (Number(targetUser.is_demo || 0) === 1) {
          return res.status(403).json({ error: 'Forbidden. Demo accounts cannot receive password reset tokens.' });
        }
        if (targetUser.status !== 'ACTIVE') {
          return res.status(400).json({
            error: 'Account must be ACTIVE before initiating a password reset.',
          });
        }
        if (targetCtx.isSuperAdmin && !actorCtx.isSuperAdmin) {
          return res.status(403).json({
            error: 'Forbidden. Only a Super Administrator can initiate a password reset for a Super Administrator.',
          });
        }
        const isTargetAdmin =
          String(targetUser.account_type || '').toUpperCase() === 'ADMINISTRATOR' ||
          targetCtx.activeRoleIds.includes('ROLE_ADMIN') ||
          targetCtx.activeRoleIds.includes('ROLE_SUPER_ADMIN');
        if (
          isTargetAdmin &&
          !actorCtx.isSuperAdmin &&
          !actorCtx.permissionSet.has('users.create_admin') &&
          !actorCtx.permissionSet.has('roles.assign_administrative')
        ) {
          return res.status(403).json({
            error: 'Forbidden. Initiating password reset for an Administrator requires administrative delegation authority.',
          });
        }

        const nowMs = Date.now();
        const nowSql = toSqlDateTime(new Date(nowMs));
        const expiresAtSql = toSqlDateTime(new Date(nowMs + 60 * 60000)); // 60 minutes TTL
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const reqIp = req.ip || '127.0.0.1';

        await db.transaction(async (trx) => {
          await trx.execute(
            `UPDATE password_reset_tokens
             SET used_at = ?
             WHERE user_id = ? AND purpose = 'PASSWORD_RESET' AND used_at IS NULL`,
            [nowSql, targetUserId]
          );
          await trx.execute(
            `INSERT INTO password_reset_tokens (id, user_id, token_hash, purpose, expires_at, requested_ip, created_at)
             VALUES (?, ?, ?, 'PASSWORD_RESET', ?, ?, ?)`,
            [generateId('prt'), targetUserId, tokenHash, expiresAtSql, reqIp, nowSql]
          );

          await recordAdminRbacAudit({
            req,
            actorUserId: req.user.id,
            targetUserId,
            action: 'ADMIN_PASSWORD_RESET_INITIATED',
            module: 'users',
            newValue: { purpose: 'PASSWORD_RESET', expiresAt: expiresAtSql },
            reason,
            executor: trx,
            skipMirrorAudit: true,
          });
        });

        await logAudit(
          req.user.id,
          'ADMIN_PASSWORD_RESET_INITIATED',
          'USER',
          targetUserId,
          { purpose: 'PASSWORD_RESET', expiresAt: expiresAtSql, reason },
          reqIp
        ).catch(() => {});

        const mailTransportConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER);
        res.json({
          success: true,
          userId: targetUserId,
          email: String(targetUser.email),
          expiresAt: expiresAtSql,
          mailTransportConfigured,
        });
      } catch (err) {
        console.error('[AURUM-RBAC] Initiate password reset failed:', err);
        res.status(500).json({ error: 'Failed to initiate password reset.' });
      }
    }
  );

  // 22. Account Audit & Departmental Timeline for a User
  router.get(
    '/admin/rbac/users/:id/history',
    requireAnyPermission(['users.view', 'audit_logs.view', 'roles.view']),
    async (req: AuthAwareRequest, res: Response) => {
      try {
        const targetUserId = String(req.params.id);
        const targetUser = await db.queryOne<any>('SELECT id FROM users WHERE id = ?', [targetUserId]);
        if (!targetUser) {
          return res.status(404).json({ error: 'User not found.' });
        }

        const [adminAudits, coreAudits, deptHistory] = await Promise.all([
          db.queryAll<any>(
            `SELECT a.id, a.action, a.module, a.target_role_id, a.permission_code,
                    a.old_value, a.new_value, a.reason, a.created_at,
                    actor.email AS actor_email
             FROM admin_audit_logs a
             LEFT JOIN users actor ON a.actor_user_id = actor.id
             WHERE a.target_user_id = ?
             ORDER BY a.created_at DESC
             LIMIT 100`,
            [targetUserId]
          ),
          db.queryAll<any>(
            `SELECT l.id, l.action, l.resource_type, l.details_json, l.ip_address, l.created_at,
                    actor.email AS actor_email
             FROM audit_logs l
             LEFT JOIN users actor ON l.actor_id = actor.id
             WHERE (l.resource_type IN ('USER', 'USER_PROFILE', 'EXTERNAL_CLIENT') AND l.resource_id = ?)
                OR (l.actor_id = ? AND l.action IN ('USER_REGISTERED', 'USER_LOGGED_IN', 'GOOGLE_USER_REGISTERED', 'GOOGLE_ACCOUNT_LINKED', 'GOOGLE_USER_LOGGED_IN', 'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'ACCOUNT_INVITATION_ACTIVATED', 'PASSWORD_ROTATED', 'USER_LANGUAGE_UPDATED'))
             ORDER BY l.created_at DESC
             LIMIT 100`,
            [targetUserId, targetUserId]
          ),
          db.queryAll<any>(
            `SELECT h.id, h.previous_department_id, h.new_department_id, h.reason, h.created_at,
                    prev_d.name AS previous_department_name, new_d.name AS new_department_name,
                    actor.email AS actor_email
             FROM department_assignment_history h
             LEFT JOIN departments prev_d ON h.previous_department_id = prev_d.id
             LEFT JOIN departments new_d ON h.new_department_id = new_d.id
             LEFT JOIN users actor ON h.assigned_by = actor.id
             WHERE h.user_id = ?
             ORDER BY h.created_at DESC
             LIMIT 50`,
            [targetUserId]
          ),
        ]);

        const entries: Array<{
          id: string;
          source: 'RBAC' | 'AUTH_AUDIT' | 'DEPARTMENT';
          action: string;
          actorEmail: string | null;
          summary: string;
          reason: string | null;
          createdAt: string;
        }> = [];

        for (const a of adminAudits) {
          entries.push({
            id: String(a.id),
            source: 'RBAC',
            action: String(a.action),
            actorEmail: a.actor_email ? String(a.actor_email) : null,
            summary: a.target_role_id
              ? `${a.module}:${a.target_role_id}`
              : a.permission_code
              ? `${a.module}:${a.permission_code}`
              : String(a.module || 'rbac'),
            reason: a.reason ? String(a.reason) : null,
            createdAt: String(a.created_at),
          });
        }

        for (const l of coreAudits) {
          entries.push({
            id: String(l.id),
            source: 'AUTH_AUDIT',
            action: String(l.action),
            actorEmail: l.actor_email ? String(l.actor_email) : null,
            summary: `${l.resource_type}${l.ip_address ? ` (${l.ip_address})` : ''}`,
            reason: null,
            createdAt: String(l.created_at),
          });
        }

        for (const d of deptHistory) {
          entries.push({
            id: String(d.id),
            source: 'DEPARTMENT',
            action: d.new_department_id ? 'DEPARTMENT_ASSIGNED' : 'DEPARTMENT_CLEARED',
            actorEmail: d.actor_email ? String(d.actor_email) : null,
            summary: `${d.previous_department_name || '—'} → ${d.new_department_name || '—'}`,
            reason: d.reason ? String(d.reason) : null,
            createdAt: String(d.created_at),
          });
        }

        entries.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        res.json({ history: entries.slice(0, 150) });
      } catch (err) {
        console.error('[AURUM-RBAC] Get user history failed:', err);
        res.status(500).json({ error: 'Failed to load account history.' });
      }
    }
  );

  return router;
}
