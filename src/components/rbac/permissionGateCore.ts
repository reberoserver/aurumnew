import type { User } from '../../types.ts';

export function evaluatePermissionGate(
  user: User | null | undefined,
  opts: { permission?: string; anyOf?: string[]; allOf?: string[] }
): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  const permSet = new Set(Array.isArray(user.permissions) ? user.permissions : []);
  if (opts.permission && !permSet.has(opts.permission)) return false;
  if (opts.anyOf && opts.anyOf.length > 0 && !opts.anyOf.some((c) => permSet.has(c))) return false;
  if (opts.allOf && opts.allOf.length > 0 && !opts.allOf.every((c) => permSet.has(c))) return false;
  return true;
}
