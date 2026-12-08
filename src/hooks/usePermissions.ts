import { useMemo } from 'react';
import type { User } from '../types.ts';

function normalizePermList(user?: User | null): string[] {
  if (!user || !Array.isArray(user.permissions)) return [];
  return user.permissions;
}

export function userHasPermission(user: User | null | undefined, code: string): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  return normalizePermList(user).includes(code);
}

export function userHasAnyPermission(user: User | null | undefined, codes: string[]): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  if (!codes || codes.length === 0) return true;
  const set = new Set(normalizePermList(user));
  return codes.some((c) => set.has(c));
}

export function userHasAllPermissions(user: User | null | undefined, codes: string[]): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  if (!codes || codes.length === 0) return true;
  const set = new Set(normalizePermList(user));
  return codes.every((c) => set.has(c));
}

export function useCurrentUser(user?: User | null) {
  return useMemo(() => {
    const permissions = normalizePermList(user);
    const roles = Array.isArray(user?.roles) ? user!.roles : [];
    const isSuperAdmin = Boolean(user?.isSuperAdmin) || roles.includes('ROLE_SUPER_ADMIN');
    const canAccessAdmin = Boolean(user?.canAccessAdmin);
    return {
      user: user || null,
      roles,
      permissions,
      isSuperAdmin,
      canAccessAdmin,
      isClientOnly: Boolean(roles.includes('ROLE_CLIENT') && !canAccessAdmin),
    };
  }, [user]);
}

export function usePermissions(user?: User | null) {
  return useMemo(() => {
    const permList = normalizePermList(user);
    const permSet = new Set(permList);
    const isActive = Boolean(user && user.status === 'ACTIVE');

    const can = (code: string): boolean => isActive && permSet.has(code);
    const canAny = (codes: string[]): boolean => {
      if (!isActive) return false;
      if (!codes || codes.length === 0) return true;
      return codes.some((c) => permSet.has(c));
    };
    const canAll = (codes: string[]): boolean => {
      if (!isActive) return false;
      if (!codes || codes.length === 0) return true;
      return codes.every((c) => permSet.has(c));
    };

    return {
      permissions: permList,
      permissionSet: permSet,
      can,
      canAny,
      canAll,
      canAccessAdmin: Boolean(isActive && user?.canAccessAdmin),
      isSuperAdmin: Boolean(isActive && (user?.isSuperAdmin || user?.roles?.includes('ROLE_SUPER_ADMIN'))),
    };
  }, [user]);
}
