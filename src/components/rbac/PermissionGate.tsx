import React from 'react';
import { ShieldAlert, ArrowLeft } from 'lucide-react';
import type { User } from '../../types.ts';
import { usePermissions } from '../../hooks/usePermissions.ts';
import { useLanguage } from '../../i18n/LanguageContext.tsx';
import { evaluatePermissionGate } from './permissionGateCore.ts';

export { evaluatePermissionGate };

export interface PermissionGateProps {
  user: User | null | undefined;
  permission?: string;
  anyOf?: string[];
  allOf?: string[];
  fallback?: React.ReactNode;
  children: React.ReactNode;
}

export const PermissionGate: React.FC<PermissionGateProps> = ({
  user,
  permission,
  anyOf,
  allOf,
  fallback = null,
  children,
}) => {
  const allowed = evaluatePermissionGate(user, { permission, anyOf, allOf });
  if (!allowed) return <>{fallback}</>;
  return <>{children}</>;
};

export interface UnauthorizedAccessViewProps {
  requiredPermissions?: string[];
  moduleLabel?: string;
  onBack?: () => void;
}

export const UnauthorizedAccessView: React.FC<UnauthorizedAccessViewProps> = ({
  requiredPermissions,
  moduleLabel,
  onBack,
}) => {
  const { t } = useLanguage();
  return (
    <div className="p-8 sm:p-10 rounded-2xl bg-[#101827] border border-red-900/50 text-center space-y-4 max-w-2xl mx-auto my-6">
      <div className="w-12 h-12 rounded-2xl bg-red-950/80 border border-red-800/70 flex items-center justify-center mx-auto text-red-300">
        <ShieldAlert className="w-6 h-6" />
      </div>
      <div className="space-y-1.5">
        <h2 className="text-base sm:text-lg font-bold text-white font-display">
          {t('adminRbac.unauthorizedTitle')}
        </h2>
        <p className="text-xs text-slate-300 leading-relaxed max-w-lg mx-auto">
          {moduleLabel
            ? t('adminRbac.unauthorizedModuleDesc', { module: moduleLabel })
            : t('adminRbac.unauthorizedDesc')}
        </p>
      </div>
      {requiredPermissions && requiredPermissions.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
          {requiredPermissions.map((code) => (
            <span
              key={code}
              className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 font-mono text-[11px] text-amber-300"
            >
              {code}
            </span>
          ))}
        </div>
      )}
      {onBack && (
        <div className="pt-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white border border-slate-700 transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>{t('adminRbac.backToAuthorized')}</span>
          </button>
        </div>
      )}
    </div>
  );
};

export interface RequirePermissionProps extends PermissionGateProps {
  moduleLabel?: string;
  onBack?: () => void;
}

export const RequirePermission: React.FC<RequirePermissionProps> = ({
  user,
  permission,
  anyOf,
  allOf,
  fallback,
  moduleLabel,
  onBack,
  children,
}) => {
  const { can, canAny, canAll } = usePermissions(user);
  let allowed = true;
  if (permission) allowed = allowed && can(permission);
  if (anyOf && anyOf.length > 0) allowed = allowed && canAny(anyOf);
  if (allOf && allOf.length > 0) allowed = allowed && canAll(allOf);

  if (!allowed) {
    if (fallback !== undefined) return <>{fallback}</>;
    const required = [
      ...(permission ? [permission] : []),
      ...(anyOf || []),
      ...(allOf || []),
    ];
    return <UnauthorizedAccessView requiredPermissions={required} moduleLabel={moduleLabel} onBack={onBack} />;
  }
  return <>{children}</>;
};
