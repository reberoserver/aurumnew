import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Users,
  Search,
  UserPlus,
  RefreshCw,
  ShieldCheck,
  KeyRound,
  Network,
  Clock,
  Calendar,
  UserCheck,
  UserCog,
  PauseCircle,
  CheckCircle2,
  Ban,
  History,
  Lock,
  Eye,
  EyeOff,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  X,
  RotateCcw,
} from 'lucide-react';
import type {
  User,
  AccountType,
  RbacRole,
  RbacPermission,
  RbacUserSummary,
  RbacUsersPagination,
  RbacUsersSummaryCounts,
  RbacUserAccessDetail,
  RbacDelegationOptions,
  RbacUserHistoryEntry,
  RbacDepartment,
} from '../../types.ts';
import type { SupportedLanguage } from '../../config/market.ts';
import { MARKET_CONFIG } from '../../config/market.ts';
import { api } from '../../api.ts';
import { usePermissions } from '../../hooks/usePermissions.ts';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

interface UserManagementProps {
  currentUser: User;
  onBanner: (banner: { type: 'success' | 'error'; text: string } | null) => void;
  onRbacUpdated?: () => Promise<any> | void;
}

const PAGE_SIZE = 20;

export const UserManagement: React.FC<UserManagementProps> = ({
  currentUser,
  onBanner,
  onRbacUpdated,
}) => {
  const { t, language, tStatus, formatDateTime } = useLanguage();
  const { can, canAny, isSuperAdmin } = usePermissions(currentUser);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [delegationOptions, setDelegationOptions] = useState<RbacDelegationOptions | null>(null);
  const [roles, setRoles] = useState<RbacRole[]>([]);
  const [permissions, setPermissions] = useState<RbacPermission[]>([]);
  const [departments, setDepartments] = useState<RbacDepartment[]>([]);
  const [supervisorPool, setSupervisorPool] = useState<RbacUserSummary[]>([]);

  // Directory filters & pagination
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [accountTypeFilter, setAccountTypeFilter] = useState<'ALL' | AccountType>('ALL');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');
  const [departmentFilter, setDepartmentFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED'>('ALL');
  const [staffOnly, setStaffOnly] = useState(false);
  const [page, setPage] = useState(1);

  const [users, setUsers] = useState<RbacUserSummary[]>([]);
  const [pagination, setPagination] = useState<RbacUsersPagination>({
    page: 1,
    pageSize: PAGE_SIZE,
    total: 0,
    totalPages: 1,
  });
  const [summaryCounts, setSummaryCounts] = useState<RbacUsersSummaryCounts | null>(null);

  // Selected user inspection
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [userAccessDetail, setUserAccessDetail] = useState<RbacUserAccessDetail | null>(null);
  const [userHistory, setUserHistory] = useState<RbacUserHistoryEntry[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Inline department & role forms
  const [assignDeptId, setAssignDeptId] = useState('');
  const [assignSupervisorId, setAssignSupervisorId] = useState('');
  const [assignDeptReason, setAssignDeptReason] = useState('');

  const [assignRoleId, setAssignRoleId] = useState('');
  const [assignRoleReason, setAssignRoleReason] = useState('');
  const [assignRoleExpiresAt, setAssignRoleExpiresAt] = useState('');

  const [overridePermCode, setOverridePermCode] = useState('');
  const [overrideEffect, setOverrideEffect] = useState<'ALLOW' | 'DENY'>('DENY');
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideExpiresAt, setOverrideExpiresAt] = useState('');

  // Confirmation & action modals
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createAccountType, setCreateAccountType] = useState<AccountType>('STAFF');
  const [createMode, setCreateMode] = useState<'PASSWORD' | 'INVITE'>('PASSWORD');
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [createFirstName, setCreateFirstName] = useState('');
  const [createLastName, setCreateLastName] = useState('');
  const [createEmail, setCreateEmail] = useState('');
  const [createPhone, setCreatePhone] = useState('+243');
  const [createPassword, setCreatePassword] = useState('');
  const [createRoleIds, setCreateRoleIds] = useState<string[]>([]);
  const [createDeptId, setCreateDeptId] = useState('');
  const [createCountryCode, setCreateCountryCode] = useState<string>(MARKET_CONFIG.countryCode);
  const [createCity, setCreateCity] = useState<string>(MARKET_CONFIG.launchCity);
  const [createPreferredLang, setCreatePreferredLang] = useState<SupportedLanguage>(MARKET_CONFIG.defaultLanguage);
  const [createInitialStatus, setCreateInitialStatus] = useState<'ACTIVE' | 'SUSPENDED'>('ACTIVE');
  const [createClientBizName, setCreateClientBizName] = useState('');
  const [createClientType, setCreateClientType] = useState<'BUSINESS' | 'INDIVIDUAL'>('BUSINESS');
  const [createClientCountry, setCreateClientCountry] = useState<string>(MARKET_CONFIG.countryNameEn);
  const [createClientDesc, setCreateClientDesc] = useState('');
  const [createClientVerifyNow, setCreateClientVerifyNow] = useState(false);
  const [createReason, setCreateReason] = useState('');

  const [editingProfileUser, setEditingProfileUser] = useState<RbacUserSummary | null>(null);
  const [editFirstName, setEditFirstName] = useState('');
  const [editLastName, setEditLastName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editCity, setEditCity] = useState('');
  const [editCountryCode, setEditCountryCode] = useState<string>(MARKET_CONFIG.countryCode);
  const [editPreferredLang, setEditPreferredLang] = useState<SupportedLanguage>(MARKET_CONFIG.defaultLanguage);
  const [editProfileReason, setEditProfileReason] = useState('');

  const [statusModal, setStatusModal] = useState<{
    userId: string;
    fullName: string;
    nextStatus: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  } | null>(null);
  const [statusReason, setStatusReason] = useState('');

  const [resetPasswordModal, setResetPasswordModal] = useState<{
    userId: string;
    email: string;
    fullName: string;
  } | null>(null);
  const [resetPasswordReason, setResetPasswordReason] = useState('');

  const [revokeRoleModal, setRevokeRoleModal] = useState<{ roleId: string; roleName: string } | null>(null);
  const [revokeRoleReason, setRevokeRoleReason] = useState('');

  const [revokeOverrideModal, setRevokeOverrideModal] = useState<{ permissionCode: string } | null>(null);
  const [revokeOverrideReason, setRevokeOverrideReason] = useState('');

  // Permissions evaluation
  const canViewRoles = canAny(['roles.view', 'roles.manage']);
  const canAssignAnyRole = canAny([
    'roles.manage',
    'roles.assign_operational',
    'roles.assign_financial',
    'roles.assign_compliance',
    'roles.assign_administrative',
  ]);
  const creatableAccountTypes: AccountType[] = delegationOptions?.creatableAccountTypes || [];
  const hasCreatePerm = canAny([
    'users.create',
    'users.create_member',
    'users.create_staff',
    'users.create_client',
    'users.create_admin',
  ]);
  const canCreateUsers = hasCreatePerm && (!delegationOptions || creatableAccountTypes.length > 0);
  const canUpdateUsers = delegationOptions ? delegationOptions.canUpdateUsers : can('users.update');
  const canSuspendUsers = delegationOptions ? delegationOptions.canSuspendUsers : can('users.suspend');
  const canAssignDepartments = delegationOptions
    ? delegationOptions.canAssignDepartments
    : canAny(['departments.assign', 'departments.manage']);
  const canManageOverrides = delegationOptions
    ? delegationOptions.canManageOverrides
    : can('permissions.manage');

  const getDeptLabel = useCallback(
    (d?: { name?: string | null; nameFr?: string | null; nameEn?: string | null; nameLn?: string | null } | null): string => {
      if (!d) return '';
      if (language === 'en') return d.nameEn || d.name || d.nameFr || '';
      if (language === 'ln') return d.nameLn || d.nameFr || d.name || d.nameEn || '';
      return d.nameFr || d.name || d.nameEn || '';
    },
    [language]
  );

  const assignableRoleMap = useMemo(() => {
    const m = new Map<string, { id: string; roleName: string; canAssign: boolean; blockReason: string | null }>();
    for (const r of delegationOptions?.assignableRoles || []) {
      m.set(r.id, r);
    }
    return m;
  }, [delegationOptions]);

  // Role filter dropdown choices: use roles catalog if viewable, otherwise delegationOptions.assignableRoles
  const roleFilterOptions = useMemo(() => {
    if (roles.length > 0) {
      return roles.map((r) => ({ id: r.id, label: `${r.roleName} (${r.id})` }));
    }
    const opts: Array<{ id: string; label: string }> = [];
    for (const r of delegationOptions?.assignableRoles || []) {
      opts.push({ id: r.id, label: `${r.roleName} (${r.id})` });
    }
    return opts;
  }, [roles, delegationOptions]);

  // Debounce search query and reset page to 1 when filters change
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 220);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadMetadata = useCallback(async () => {
    const [delRes, rolesRes, permsRes, deptsRes, supRes] = await Promise.all([
      api.adminGetRbacDelegationOptions().catch(() => null),
      canViewRoles ? api.adminGetRbacRoles().catch(() => ({ roles: [] as RbacRole[] })) : Promise.resolve({ roles: [] as RbacRole[] }),
      canManageOverrides
        ? api.adminGetRbacPermissions().catch(() => ({ permissions: [] as RbacPermission[], groupedByModule: {} }))
        : Promise.resolve({ permissions: [] as RbacPermission[], groupedByModule: {} }),
      api.adminGetDepartments().catch(() => ({ departments: [] as RbacDepartment[] })),
      api.adminGetRbacUsers({ status: 'ACTIVE', page: 1, pageSize: 100 }).catch(() => ({ users: [] as RbacUserSummary[] })),
    ]);

    setDelegationOptions(delRes);
    setRoles(rolesRes.roles || []);
    setPermissions(permsRes.permissions || []);
    setDepartments(deptsRes.departments || []);
    setSupervisorPool(supRes.users || []);

    if (!assignRoleId && delRes?.assignableRoles) {
      const firstAssignable =
        delRes.assignableRoles.find((r) => r.canAssign && r.id !== 'ROLE_SUPER_ADMIN' && r.id !== 'ROLE_MEMBER') ||
        delRes.assignableRoles.find((r) => r.canAssign);
      if (firstAssignable) {
        setAssignRoleId(firstAssignable.id);
      }
    }
    if (!overridePermCode && (permsRes.permissions || []).length > 0) {
      setOverridePermCode(permsRes.permissions[0].code);
    }
  }, [canViewRoles, canManageOverrides, assignRoleId, overridePermCode]);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.adminGetRbacUsers({
        search: debouncedSearch || undefined,
        staffOnly,
        accountType: accountTypeFilter,
        roleId: roleFilter,
        departmentId: departmentFilter,
        status: statusFilter,
        page,
        pageSize: PAGE_SIZE,
      });
      setUsers(res.users || []);
      if (res.pagination) {
        setPagination(res.pagination);
      } else {
        setPagination({
          page: 1,
          pageSize: PAGE_SIZE,
          total: (res.users || []).length,
          totalPages: 1,
        });
      }
      if (res.summaryCounts) {
        setSummaryCounts(res.summaryCounts);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminRbac.inspectUserError') });
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, staffOnly, accountTypeFilter, roleFilter, departmentFilter, statusFilter, page, onBanner, t]);

  useEffect(() => {
    loadMetadata();
  }, [loadMetadata]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const loadSelectedUserDetail = useCallback(
    async (userId: string) => {
      setSelectedUserId(userId);
      setDetailLoading(true);
      try {
        const [detail, histRes] = await Promise.all([
          api.adminGetUserRbacAccess(userId),
          api.adminGetRbacUserHistory(userId).catch(() => ({ history: [] as RbacUserHistoryEntry[] })),
        ]);
        setUserAccessDetail(detail);
        setUserHistory(histRes.history || []);
        setAssignDeptId(detail.department?.id || '');
        setAssignSupervisorId(detail.department?.supervisorUserId || '');
        setAssignDeptReason('');
      } catch (err: any) {
        onBanner({ type: 'error', text: err.message || t('adminRbac.inspectUserError') });
      } finally {
        setDetailLoading(false);
      }
    },
    [onBanner, t]
  );

  const selectedUserSummary = useMemo(
    () => users.find((u) => u.id === selectedUserId) || null,
    [users, selectedUserId]
  );

  const defaultRolesForAccountType = (acctType: AccountType): string[] => {
    if (acctType === 'MEMBER') return ['ROLE_MEMBER'];
    if (acctType === 'CLIENT') return ['ROLE_CLIENT'];
    const pool = delegationOptions?.assignableRoles || [];
    if (acctType === 'ADMINISTRATOR') {
      const adminRole = pool.find((r) => r.canAssign && (r.id === 'ROLE_ADMIN' || r.id === 'ROLE_SUPER_ADMIN'));
      return adminRole ? [adminRole.id] : ['ROLE_ADMIN'];
    }
    const staffRole = pool.find(
      (r) =>
        r.canAssign &&
        !['ROLE_MEMBER', 'ROLE_CLIENT', 'ROLE_ADMIN', 'ROLE_SUPER_ADMIN'].includes(r.id)
    );
    return staffRole ? [staffRole.id] : [];
  };

  const openCreateModal = () => {
    const allowed = creatableAccountTypes.length > 0 ? creatableAccountTypes : (['STAFF'] as AccountType[]);
    const initialType: AccountType = allowed.includes('STAFF') ? 'STAFF' : allowed[0];
    setCreateAccountType(initialType);
    setCreateMode('PASSWORD');
    setShowCreatePassword(false);
    setCreateFirstName('');
    setCreateLastName('');
    setCreateEmail('');
    setCreatePhone('+243');
    setCreatePassword('');
    setCreateRoleIds(defaultRolesForAccountType(initialType));
    setCreateDeptId('');
    setCreateCountryCode(MARKET_CONFIG.countryCode);
    setCreateCity(MARKET_CONFIG.launchCity);
    setCreatePreferredLang(language);
    setCreateInitialStatus('ACTIVE');
    setCreateClientBizName('');
    setCreateClientType('BUSINESS');
    setCreateClientCountry(MARKET_CONFIG.countryNameEn);
    setCreateClientDesc('');
    setCreateClientVerifyNow(false);
    setCreateReason('');
    setShowCreateModal(true);
  };

  const handleSelectCreateType = (nextType: AccountType) => {
    setCreateAccountType(nextType);
    setCreateRoleIds(defaultRolesForAccountType(nextType));
    if (nextType === 'MEMBER' || nextType === 'CLIENT') {
      setCreateDeptId('');
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    const emailTrimmed = createEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed)) {
      onBanner({ type: 'error', text: t('adminRbac.validationInvalidEmail') });
      return;
    }
    if (createPhone.trim().length < 6) {
      onBanner({ type: 'error', text: t('adminRbac.validationPhoneShort') });
      return;
    }
    if (createMode === 'PASSWORD' && createPassword.length < 10) {
      onBanner({ type: 'error', text: t('adminRbac.staffPasswordMin') });
      return;
    }
    if (createAccountType === 'CLIENT' && !createClientBizName.trim()) {
      onBanner({ type: 'error', text: t('adminRbac.validationClientBizRequired') });
      return;
    }
    if ((createAccountType === 'STAFF' || createAccountType === 'ADMINISTRATOR') && createRoleIds.length === 0) {
      onBanner({ type: 'error', text: t('adminRbac.staffRoleRequired') });
      return;
    }

    setSaving(true);
    try {
      const res = await api.adminCreateStaffUser({
        email: emailTrimmed,
        phoneNumber: createPhone.trim(),
        creationMode: createMode,
        password: createMode === 'PASSWORD' ? createPassword : undefined,
        firstName: createFirstName.trim(),
        lastName: createLastName.trim(),
        accountType: createAccountType,
        roleIds: createRoleIds,
        departmentId:
          createAccountType === 'STAFF' || createAccountType === 'ADMINISTRATOR'
            ? createDeptId || undefined
            : undefined,
        status: createInitialStatus,
        countryCode: createCountryCode,
        city: createCity.trim() || MARKET_CONFIG.launchCity,
        preferredLanguage: createPreferredLang,
        ...(createAccountType === 'CLIENT'
          ? {
              businessName: createClientBizName.trim(),
              clientType: createClientType,
              country: createClientCountry.trim() || MARKET_CONFIG.countryNameEn,
              businessDescription: createClientDesc.trim(),
              verifyClient: createClientVerifyNow,
            }
          : {}),
        reason: createReason.trim() || `Provisioned ${createAccountType} via User Management`,
      });
      onBanner({
        type: 'success',
        text: res.inviteIssued
          ? t('adminRbac.userInviteCreatedMsg', { email: res.user.email })
          : t('adminRbac.userCreatedMsg', { email: res.user.email }),
      });
      setShowCreateModal(false);
      setCreatePassword('');
      await Promise.all([loadUsers(), loadMetadata()]);
      if (res.user.id) {
        await loadSelectedUserDetail(res.user.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const openEditProfileModal = (summary: RbacUserSummary) => {
    setEditingProfileUser(summary);
    setEditFirstName(summary.firstName || summary.fullName.split(' ')[0] || '');
    setEditLastName(summary.lastName || summary.fullName.split(' ').slice(1).join(' ') || '');
    setEditPhone(summary.phoneNumber || '');
    setEditCity(summary.city || MARKET_CONFIG.launchCity);
    setEditCountryCode(summary.countryCode || MARKET_CONFIG.countryCode);
    setEditPreferredLang((summary.preferredLanguage as SupportedLanguage) || MARKET_CONFIG.defaultLanguage);
    setEditProfileReason('');
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProfileUser) return;
    if (editPhone.trim().length < 6) {
      onBanner({ type: 'error', text: t('adminRbac.validationPhoneShort') });
      return;
    }
    setSaving(true);
    try {
      await api.adminUpdateRbacUser(editingProfileUser.id, {
        firstName: editFirstName.trim(),
        lastName: editLastName.trim(),
        phoneNumber: editPhone.trim(),
        city: editCity.trim(),
        countryCode: editCountryCode,
        preferredLanguage: editPreferredLang,
        reason: editProfileReason.trim() || 'Administrative profile update',
      });
      onBanner({ type: 'success', text: t('adminRbac.userUpdatedMsg', { email: editingProfileUser.email }) });
      const targetId = editingProfileUser.id;
      setEditingProfileUser(null);
      await loadUsers();
      await loadSelectedUserDetail(targetId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmStatusChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!statusModal) return;
    if (statusReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminUpdateRbacUserStatus(statusModal.userId, {
        status: statusModal.nextStatus,
        reason: statusReason.trim(),
      });
      onBanner({
        type: 'success',
        text: t('adminRbac.userStatusUpdatedMsg', {
          name: statusModal.fullName,
          status: tStatus(statusModal.nextStatus),
        }),
      });
      const targetId = statusModal.userId;
      setStatusModal(null);
      setStatusReason('');
      await loadUsers();
      await loadSelectedUserDetail(targetId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmInitiatePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetPasswordModal) return;
    if (resetPasswordReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      const res = await api.adminInitiatePasswordReset(resetPasswordModal.userId, resetPasswordReason.trim());
      const baseMsg = t('adminRbac.initiateResetSuccess', {
        email: res.email,
        expires: formatDateTime(res.expiresAt),
      });
      onBanner({
        type: 'success',
        text: res.mailTransportConfigured ? baseMsg : `${baseMsg} ${t('adminRbac.initiateResetNoMailerHint')}`,
      });
      const targetId = resetPasswordModal.userId;
      setResetPasswordModal(null);
      setResetPasswordReason('');
      await loadSelectedUserDetail(targetId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleAssignDepartment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId) return;
    if (assignDeptReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminAssignUserDepartment(selectedUserId, {
        departmentId: assignDeptId || null,
        supervisorUserId: assignSupervisorId || null,
        reason: assignDeptReason.trim(),
      });
      onBanner({ type: 'success', text: t('adminRbac.deptAssigned') });
      setAssignDeptReason('');
      await Promise.all([loadUsers(), loadSelectedUserDetail(selectedUserId)]);
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleAssignRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId || !assignRoleId) return;
    if (assignRoleReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminAssignUserRole(selectedUserId, {
        roleId: assignRoleId,
        reason: assignRoleReason.trim(),
        expiresAt: assignRoleExpiresAt ? new Date(assignRoleExpiresAt).toISOString() : null,
      });
      onBanner({ type: 'success', text: t('adminRbac.roleAssignedMsg', { roleId: assignRoleId }) });
      setAssignRoleReason('');
      setAssignRoleExpiresAt('');
      await Promise.all([loadUsers(), loadSelectedUserDetail(selectedUserId)]);
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmRevokeRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId || !revokeRoleModal) return;
    setSaving(true);
    try {
      await api.adminRevokeUserRole(
        selectedUserId,
        revokeRoleModal.roleId,
        revokeRoleReason.trim() || 'Revoked via User Management'
      );
      onBanner({ type: 'success', text: t('adminRbac.roleRevokedMsg', { roleId: revokeRoleModal.roleId }) });
      setRevokeRoleModal(null);
      setRevokeRoleReason('');
      await Promise.all([loadUsers(), loadSelectedUserDetail(selectedUserId)]);
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleSetOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId || !overridePermCode) return;
    if (overrideReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminSetUserPermissionOverride(selectedUserId, {
        permissionCode: overridePermCode,
        effect: overrideEffect,
        reason: overrideReason.trim(),
        expiresAt: overrideExpiresAt ? new Date(overrideExpiresAt).toISOString() : null,
      });
      onBanner({
        type: 'success',
        text: t('adminRbac.overrideSavedMsg', { effect: overrideEffect, code: overridePermCode }),
      });
      setOverrideReason('');
      setOverrideExpiresAt('');
      await Promise.all([loadUsers(), loadSelectedUserDetail(selectedUserId)]);
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmRevokeOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedUserId || !revokeOverrideModal) return;
    setSaving(true);
    try {
      await api.adminRemoveUserPermissionOverride(
        selectedUserId,
        revokeOverrideModal.permissionCode,
        revokeOverrideReason.trim() || 'Override revoked via User Management'
      );
      onBanner({
        type: 'success',
        text: t('adminRbac.overrideRevokedMsg', { code: revokeOverrideModal.permissionCode }),
      });
      setRevokeOverrideModal(null);
      setRevokeOverrideReason('');
      await Promise.all([loadUsers(), loadSelectedUserDetail(selectedUserId)]);
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleResetFilters = () => {
    setSearchInput('');
    setDebouncedSearch('');
    setAccountTypeFilter('ALL');
    setRoleFilter('ALL');
    setDepartmentFilter('ALL');
    setStatusFilter('ALL');
    setStaffOnly(false);
    setPage(1);
  };

  const fromIdx = pagination.total === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1;
  const toIdx = Math.min(pagination.total, pagination.page * pagination.pageSize);

  return (
    <div className="space-y-6">
      {/* Module Header */}
      <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Users className="w-5 h-5 text-amber-400 shrink-0" />
            <h2 className="text-lg font-bold text-white font-display">{t('adminRbac.userMgmtTitle')}</h2>
          </div>
          <p className="text-xs text-slate-400 max-w-2xl">{t('adminRbac.userMgmtSubtitle')}</p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              loadUsers();
              if (selectedUserId) loadSelectedUserDetail(selectedUserId);
            }}
            disabled={loading}
            className="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-slate-200 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
            title={t('common.refresh')}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </button>

          {canCreateUsers && (
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] shadow-sm flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>{t('adminRbac.createUserBtn')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Compact Account Classification Summary Bar */}
      {summaryCounts && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-3">
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.summaryTotal')}</div>
            <div className="text-lg font-bold text-white font-mono tabular-nums mt-0.5">{summaryCounts.total}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.accountType.MEMBER')}</div>
            <div className="text-lg font-bold text-slate-200 font-mono tabular-nums mt-0.5">
              {summaryCounts.byAccountType.MEMBER}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.accountType.STAFF')}</div>
            <div className="text-lg font-bold text-sky-300 font-mono tabular-nums mt-0.5">
              {summaryCounts.byAccountType.STAFF}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.accountType.CLIENT')}</div>
            <div className="text-lg font-bold text-amber-300 font-mono tabular-nums mt-0.5">
              {summaryCounts.byAccountType.CLIENT}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.accountType.ADMINISTRATOR')}</div>
            <div className="text-lg font-bold text-purple-300 font-mono tabular-nums mt-0.5">
              {summaryCounts.byAccountType.ADMINISTRATOR}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.summaryActive')}</div>
            <div className="text-lg font-bold text-emerald-400 font-mono tabular-nums mt-0.5">
              {summaryCounts.byStatus.ACTIVE}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-[11px] text-slate-400">{t('adminRbac.summarySuspended')}</div>
            <div className="text-lg font-bold text-red-400 font-mono tabular-nums mt-0.5">
              {summaryCounts.byStatus.SUSPENDED + summaryCounts.byStatus.DEACTIVATED}
            </div>
          </div>
        </div>
      )}

      {/* Main Master-Detail Directory */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Filters, Directory List & Pagination */}
        <div className="lg:col-span-5 space-y-3">
          <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t('adminRbac.searchPlaceholderId')}
                className="w-full pl-9 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <select
                value={accountTypeFilter}
                onChange={(e) => {
                  setAccountTypeFilter(e.target.value as 'ALL' | AccountType);
                  setPage(1);
                }}
                className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
              >
                <option value="ALL">{t('adminRbac.filterAccountTypeAll')}</option>
                <option value="MEMBER">{t('adminRbac.accountType.MEMBER')}</option>
                <option value="STAFF">{t('adminRbac.accountType.STAFF')}</option>
                <option value="CLIENT">{t('adminRbac.accountType.CLIENT')}</option>
                <option value="ADMINISTRATOR">{t('adminRbac.accountType.ADMINISTRATOR')}</option>
              </select>

              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED');
                  setPage(1);
                }}
                className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
              >
                <option value="ALL">{t('adminRbac.filterStatusAll')}</option>
                <option value="ACTIVE">{tStatus('ACTIVE')}</option>
                <option value="SUSPENDED">{tStatus('SUSPENDED')}</option>
                <option value="DEACTIVATED">{tStatus('DEACTIVATED')}</option>
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <select
                value={roleFilter}
                onChange={(e) => {
                  setRoleFilter(e.target.value);
                  setPage(1);
                }}
                className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
              >
                <option value="ALL">{t('adminRbac.filterRoleAll')}</option>
                <option value="NONE">{t('adminRbac.filterRoleNone')}</option>
                {roleFilterOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <select
                value={departmentFilter}
                onChange={(e) => {
                  setDepartmentFilter(e.target.value);
                  setPage(1);
                }}
                className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
              >
                <option value="ALL">{t('adminRbac.filterDeptAll')}</option>
                <option value="UNASSIGNED">{t('adminRbac.filterDeptUnassigned')}</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {getDeptLabel(d)} ({d.code})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={staffOnly}
                  onChange={(e) => {
                    setStaffOnly(e.target.checked);
                    setPage(1);
                  }}
                  className="rounded border-slate-600 bg-slate-900 text-amber-400"
                />
                <span>{t('adminRbac.staffOnlyToggle')}</span>
              </label>

              <button
                type="button"
                onClick={handleResetFilters}
                className="text-[11px] font-medium text-slate-400 hover:text-amber-300 flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t('adminRbac.clearFiltersBtn')}</span>
              </button>
            </div>
          </div>

          {/* Directory Results */}
          <div className="rounded-2xl bg-[#101827] border border-slate-800 overflow-hidden">
            <div className="divide-y divide-slate-800/80 max-h-[600px] overflow-y-auto">
              {loading && users.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">{t('common.loading')}</div>
              ) : users.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400">{t('adminRbac.noMatchingUsers')}</div>
              ) : (
                users.map((u) => {
                  const selected = selectedUserId === u.id;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => loadSelectedUserDetail(u.id)}
                      className={`w-full text-left p-4 transition-colors space-y-1.5 ${
                        selected ? 'bg-amber-500/10 border-l-2 border-amber-400' : 'hover:bg-slate-900/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-white truncate">{u.fullName}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="px-1.5 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-[10px] font-mono text-amber-300">
                            {t(`adminRbac.accountType.${u.accountType}`)}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono border ${
                              u.status === 'ACTIVE'
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                : u.status === 'SUSPENDED'
                                ? 'bg-amber-950 text-amber-300 border-amber-800'
                                : 'bg-red-950 text-red-300 border-red-800'
                            }`}
                          >
                            {tStatus(u.status)}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-400">
                        <span className="truncate">{u.email}</span>
                        <span className="text-[10px] text-slate-500 shrink-0">{u.id}</span>
                      </div>

                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {u.departmentCode && (
                          <span className="px-1.5 py-0.5 rounded-md text-[10px] font-mono bg-slate-800 border border-slate-700 text-sky-300 flex items-center gap-1">
                            <Network className="w-2.5 h-2.5" />
                            <span>{u.departmentCode}</span>
                          </span>
                        )}
                        {u.roles.map((r) => (
                          <span
                            key={r.roleId}
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono border ${
                              r.isActive
                                ? 'bg-slate-900 border-slate-700 text-amber-300'
                                : 'bg-slate-950 border-slate-800 text-slate-500 line-through'
                            }`}
                          >
                            {r.roleId.replace(/^ROLE_/, '')}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Pagination Footer */}
            <div className="px-4 py-3 border-t border-slate-800 bg-[#0c121e] flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
              <span className="font-mono tabular-nums">
                {t('adminRbac.paginationSummary', {
                  from: String(fromIdx),
                  to: String(toIdx),
                  total: String(pagination.total),
                })}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={pagination.page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>{t('adminRbac.prevPage')}</span>
                </button>
                <span className="px-2 font-mono tabular-nums text-slate-300">
                  {t('adminRbac.pageBadge', {
                    page: String(pagination.page),
                    totalPages: String(pagination.totalPages),
                  })}
                </span>
                <button
                  type="button"
                  disabled={pagination.page >= pagination.totalPages || loading}
                  onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                  className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 disabled:opacity-40 flex items-center gap-1"
                >
                  <span>{t('adminRbac.nextPage')}</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Right: User Account Profile, Lifecycle Actions, Roles, Permissions & Audit */}
        <div className="lg:col-span-7">
          {detailLoading ? (
            <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400">
              {t('common.loading')}
            </div>
          ) : !userAccessDetail ? (
            <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400 space-y-2">
              <Users className="w-8 h-8 text-slate-600 mx-auto" />
              <p>{t('adminRbac.selectUserPrompt')}</p>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Profile & Account Metadata Card */}
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-bold text-white font-display">
                        {userAccessDetail.user.fullName}
                      </h3>
                      {selectedUserSummary && (
                        <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-700 text-[10px] font-mono text-amber-300">
                          {t(`adminRbac.accountType.${selectedUserSummary.accountType}`)}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded-md text-[10px] font-bold border ${
                          userAccessDetail.user.status === 'ACTIVE'
                            ? 'bg-emerald-950/80 border-emerald-800 text-emerald-300'
                            : userAccessDetail.user.status === 'SUSPENDED'
                            ? 'bg-amber-950/80 border-amber-800 text-amber-300'
                            : 'bg-red-950/80 border-red-800 text-red-300'
                        }`}
                      >
                        {tStatus(userAccessDetail.user.status)}
                      </span>
                    </div>

                    <div className="text-xs font-mono text-slate-300 break-all">
                      {userAccessDetail.user.email}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 pt-1 text-[11px] text-slate-400">
                      <div className="flex items-center gap-1.5">
                        <span className="text-slate-500">{t('adminRbac.userIdLabel')}:</span>
                        <span className="font-mono text-slate-200">{userAccessDetail.user.id}</span>
                      </div>
                      {selectedUserSummary?.phoneNumber && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-slate-500">{t('adminRbac.phoneLabel')}:</span>
                          <span className="font-mono text-slate-200">{selectedUserSummary.phoneNumber}</span>
                        </div>
                      )}
                      {selectedUserSummary?.createdAt && (
                        <div className="flex items-center gap-1.5">
                          <Calendar className="w-3 h-3 text-slate-500 shrink-0" />
                          <span>
                            {t('adminRbac.createdAtLabel')}:{' '}
                            <span className="text-slate-200 font-mono">
                              {formatDateTime(selectedUserSummary.createdAt)}
                            </span>
                          </span>
                        </div>
                      )}
                      {selectedUserSummary && (
                        <div className="flex items-center gap-1.5">
                          <UserCheck className="w-3 h-3 text-slate-500 shrink-0" />
                          <span>
                            {t('adminRbac.createdByLabel')}:{' '}
                            <span className="text-slate-200 font-mono">
                              {selectedUserSummary.createdByEmail ||
                                selectedUserSummary.createdBy ||
                                t('adminRbac.selfRegistrationLabel')}
                            </span>
                          </span>
                        </div>
                      )}
                      {selectedUserSummary && (
                        <div className="flex items-center gap-1.5">
                          <Clock className="w-3 h-3 text-slate-500 shrink-0" />
                          <span>
                            {t('adminRbac.lastLoginLabel')}:{' '}
                            <span className="text-slate-200 font-mono">
                              {selectedUserSummary.lastLoginAt
                                ? formatDateTime(selectedUserSummary.lastLoginAt)
                                : t('adminRbac.neverLoggedIn')}
                            </span>
                          </span>
                        </div>
                      )}
                      {selectedUserSummary && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-slate-500">{t('auth.city')}:</span>
                          <span className="text-slate-200">
                            {selectedUserSummary.city}
                            {selectedUserSummary.countryCode ? `, ${selectedUserSummary.countryCode}` : ''}
                            {selectedUserSummary.preferredLanguage
                              ? ` · ${selectedUserSummary.preferredLanguage.toUpperCase()}`
                              : ''}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {userAccessDetail.department && (
                      <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 text-[11px] font-semibold flex items-center gap-1">
                        <Network className="w-3 h-3 text-amber-400" />
                        <span>
                          {getDeptLabel(userAccessDetail.department)} ({userAccessDetail.department.code})
                        </span>
                      </span>
                    )}
                    {userAccessDetail.canAccessAdmin && (
                      <span className="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] font-semibold">
                        {t('adminRbac.adminConsoleEligibleBadge')}
                      </span>
                    )}
                  </div>
                </div>

                {/* Action Bar: Edit Profile, Password Reset, Suspend/Activate/Deactivate */}
                {selectedUserSummary && (
                  <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-800/80">
                    {canUpdateUsers && (
                      <button
                        type="button"
                        onClick={() => openEditProfileModal(selectedUserSummary)}
                        className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        <UserCog className="w-3.5 h-3.5" />
                        <span>{t('adminRbac.editProfileBtn')}</span>
                      </button>
                    )}

                    {canUpdateUsers &&
                      userAccessDetail.user.id !== currentUser.id &&
                      userAccessDetail.user.status === 'ACTIVE' && (
                        <button
                          type="button"
                          onClick={() => {
                            setResetPasswordModal({
                              userId: userAccessDetail.user.id,
                              email: userAccessDetail.user.email,
                              fullName: userAccessDetail.user.fullName,
                            });
                            setResetPasswordReason('');
                          }}
                          className="px-3 py-1.5 rounded-xl bg-sky-950/60 hover:bg-sky-900/70 text-sky-300 border border-sky-800/70 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>{t('adminRbac.initiateResetBtn')}</span>
                        </button>
                      )}

                    {canSuspendUsers && userAccessDetail.user.id !== currentUser.id && (
                      <>
                        {userAccessDetail.user.status !== 'ACTIVE' && (
                          <button
                            type="button"
                            onClick={() => {
                              setStatusModal({
                                userId: userAccessDetail.user.id,
                                fullName: userAccessDetail.user.fullName,
                                nextStatus: 'ACTIVE',
                              });
                              setStatusReason('');
                            }}
                            className="px-3 py-1.5 rounded-xl bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-800/70 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{t('adminRbac.statusChangeBtn.ACTIVE')}</span>
                          </button>
                        )}
                        {userAccessDetail.user.status !== 'SUSPENDED' && (
                          <button
                            type="button"
                            onClick={() => {
                              setStatusModal({
                                userId: userAccessDetail.user.id,
                                fullName: userAccessDetail.user.fullName,
                                nextStatus: 'SUSPENDED',
                              });
                              setStatusReason('');
                            }}
                            className="px-3 py-1.5 rounded-xl bg-amber-950/60 hover:bg-amber-900/70 text-amber-300 border border-amber-800/70 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
                          >
                            <PauseCircle className="w-3.5 h-3.5" />
                            <span>{t('adminRbac.statusChangeBtn.SUSPENDED')}</span>
                          </button>
                        )}
                        {userAccessDetail.user.status !== 'DEACTIVATED' && (
                          <button
                            type="button"
                            onClick={() => {
                              setStatusModal({
                                userId: userAccessDetail.user.id,
                                fullName: userAccessDetail.user.fullName,
                                nextStatus: 'DEACTIVATED',
                              });
                              setStatusReason('');
                            }}
                            className="px-3 py-1.5 rounded-xl bg-red-950/60 hover:bg-red-900/70 text-red-300 border border-red-800/70 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
                          >
                            <Ban className="w-3.5 h-3.5" />
                            <span>{t('adminRbac.statusChangeBtn.DEACTIVATED')}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Department Assignment / Transfer */}
                {canAssignDepartments &&
                  (!selectedUserSummary ||
                    selectedUserSummary.accountType === 'STAFF' ||
                    selectedUserSummary.accountType === 'ADMINISTRATOR') && (
                    <form onSubmit={handleAssignDepartment} className="pt-3 border-t border-slate-800 space-y-2.5">
                      <div className="text-xs font-semibold text-amber-300">{t('adminRbac.assignDept')}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <select
                          value={assignDeptId}
                          onChange={(e) => setAssignDeptId(e.target.value)}
                          className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                        >
                          <option value="">{t('adminRbac.noDept')}</option>
                          {departments
                            .filter((d) => d.isActive)
                            .map((d) => (
                              <option key={d.id} value={d.id}>
                                {getDeptLabel(d)} ({d.code})
                              </option>
                            ))}
                        </select>
                        <select
                          value={assignSupervisorId}
                          onChange={(e) => setAssignSupervisorId(e.target.value)}
                          className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200"
                        >
                          <option value="">
                            {t('adminRbac.supervisor')} ({t('common.optional')})
                          </option>
                          {supervisorPool
                            .filter((u) => u.id !== userAccessDetail.user.id)
                            .map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.fullName} ({u.email})
                              </option>
                            ))}
                        </select>
                      </div>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={assignDeptReason}
                          onChange={(e) => setAssignDeptReason(e.target.value)}
                          placeholder={t('adminRbac.reasonRequired')}
                          required
                          minLength={3}
                          className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                        />
                        <button
                          type="submit"
                          disabled={saving}
                          className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/40 text-xs font-bold whitespace-nowrap shrink-0"
                        >
                          {t('common.save')}
                        </button>
                      </div>
                    </form>
                  )}
              </div>

              {/* Assigned Roles */}
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-amber-400" />
                  <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.assignedRolesHeading')}</h4>
                </div>
                <div className="space-y-2">
                  {userAccessDetail.assignedRoles.map((ur) => {
                    const delOpt = assignableRoleMap.get(ur.roleId);
                    const canRevokeThis =
                      canAssignAnyRole &&
                      ur.isActive &&
                      !(userAccessDetail.user.id === currentUser.id && !isSuperAdmin) &&
                      (!delOpt || delOpt.canAssign);
                    return (
                      <div
                        key={ur.roleId}
                        className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-white">{ur.roleName}</span>
                            <span className="font-mono text-[10px] text-amber-300">{ur.roleId}</span>
                            <span
                              className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold ${
                                ur.isActive ? 'bg-emerald-950 text-emerald-300' : 'bg-red-950 text-red-300'
                              }`}
                            >
                              {ur.isActive ? tStatus('ACTIVE') : t('adminRbac.revokedBadge')}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {t('adminRbac.assignedByMeta', { email: ur.assignedBy || t('common.system') })}
                            {ur.expiresAt ? t('adminRbac.expiresMeta', { date: formatDateTime(ur.expiresAt) }) : ''}
                            {ur.reason ? ` · "${ur.reason}"` : ''}
                          </div>
                        </div>

                        {canRevokeThis ? (
                          <button
                            type="button"
                            onClick={() => {
                              setRevokeRoleModal({ roleId: ur.roleId, roleName: ur.roleName });
                              setRevokeRoleReason('');
                            }}
                            className="px-3 py-1 rounded-lg bg-red-950/50 hover:bg-red-950 text-red-300 border border-red-900/70 text-[11px] font-semibold whitespace-nowrap shrink-0"
                          >
                            {t('adminRbac.revokeBtn')}
                          </button>
                        ) : canAssignAnyRole && ur.isActive && delOpt && !delOpt.canAssign ? (
                          <span
                            title={delOpt.blockReason || t('adminRbac.delegationLockedHint')}
                            className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-500 text-[10px] flex items-center gap-1 whitespace-nowrap shrink-0"
                          >
                            <Lock className="w-3 h-3" />
                            <span>{t('adminRbac.noPermissionDelegate')}</span>
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {canAssignAnyRole && (
                  <form onSubmit={handleAssignRole} className="pt-3 border-t border-slate-800 space-y-3">
                    <div className="text-xs font-semibold text-amber-300">{t('adminRbac.assignRole')}</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <select
                        value={assignRoleId}
                        onChange={(e) => setAssignRoleId(e.target.value)}
                        className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                      >
                        {(delegationOptions?.assignableRoles || []).map((opt) => (
                          <option key={opt.id} value={opt.id} disabled={!opt.canAssign}>
                            {opt.roleName} ({opt.id})
                            {!opt.canAssign ? ` [${t('adminRbac.noPermissionDelegate')}]` : ''}
                          </option>
                        ))}
                      </select>
                      <input
                        type="datetime-local"
                        value={assignRoleExpiresAt}
                        onChange={(e) => setAssignRoleExpiresAt(e.target.value)}
                        title={t('adminRbac.optExpiryTitle')}
                        className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200"
                      />
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={assignRoleReason}
                        onChange={(e) => setAssignRoleReason(e.target.value)}
                        placeholder={t('adminRbac.reasonRequired')}
                        required
                        minLength={3}
                        className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                      />
                      <button
                        type="submit"
                        disabled={saving || !assignRoleId || assignableRoleMap.get(assignRoleId)?.canAssign === false}
                        className="px-4 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 text-xs font-bold whitespace-nowrap shrink-0 disabled:opacity-40"
                      >
                        {t('adminRbac.assignRole')}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {/* Individual Permission Overrides */}
              {(userAccessDetail.overrides.length > 0 || canManageOverrides) && (
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.overridesHeading')}</h4>
                    <span className="text-[10px] font-mono text-slate-400">{t('adminRbac.denyOverridesHint')}</span>
                  </div>

                  {userAccessDetail.overrides.length === 0 ? (
                    <div className="text-xs text-slate-400">{t('adminRbac.noOverridesMsg')}</div>
                  ) : (
                    <div className="space-y-2">
                      {userAccessDetail.overrides.map((ov) => (
                        <div
                          key={ov.id}
                          className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs ${
                            !ov.isActive
                              ? 'bg-slate-950/50 border-slate-800/60 opacity-60'
                              : ov.effect === 'DENY'
                              ? 'bg-red-950/25 border-red-900/60'
                              : 'bg-emerald-950/25 border-emerald-900/60'
                          }`}
                        >
                          <div className="space-y-0.5">
                            <div className="flex items-center gap-2">
                              <span
                                className={`px-2 py-0.5 rounded-md text-[10px] font-bold font-mono ${
                                  ov.effect === 'DENY'
                                    ? 'bg-red-950 text-red-300 border border-red-800'
                                    : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                }`}
                              >
                                {ov.effect}
                              </span>
                              <span className="font-mono font-semibold text-white">{ov.permissionCode}</span>
                              {!ov.isActive && (
                                <span className="text-[10px] text-slate-400">({t('adminRbac.revokedBadge')})</span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {t('adminRbac.byReasonMeta', {
                                email: ov.grantedBy || t('common.system'),
                                reason: ov.reason || '—',
                              })}
                              {ov.expiresAt ? t('adminRbac.expiresMeta', { date: formatDateTime(ov.expiresAt) }) : ''}
                            </div>
                          </div>

                          {canManageOverrides && ov.isActive && (
                            <button
                              type="button"
                              onClick={() => {
                                setRevokeOverrideModal({ permissionCode: ov.permissionCode });
                                setRevokeOverrideReason('');
                              }}
                              className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-300 hover:text-red-300 border border-slate-700 text-[11px] font-semibold whitespace-nowrap shrink-0"
                            >
                              {t('adminRbac.revokeBtn')}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {canManageOverrides && (
                    <form onSubmit={handleSetOverride} className="pt-3 border-t border-slate-800 space-y-3">
                      <div className="text-xs font-semibold text-amber-300">{t('adminRbac.setOverride')}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <select
                          value={overridePermCode}
                          onChange={(e) => setOverridePermCode(e.target.value)}
                          className="sm:col-span-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white font-mono"
                        >
                          {permissions.map((p) => (
                            <option key={p.id} value={p.code}>
                              {p.code} — {p.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={overrideEffect}
                          onChange={(e) => setOverrideEffect(e.target.value as 'ALLOW' | 'DENY')}
                          className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-white"
                        >
                          <option value="DENY">{t('adminRbac.overrideDenyOpt')}</option>
                          <option value="ALLOW">{t('adminRbac.overrideAllowOpt')}</option>
                        </select>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={overrideReason}
                          onChange={(e) => setOverrideReason(e.target.value)}
                          placeholder={t('adminRbac.reasonRequired')}
                          required
                          minLength={3}
                          className="sm:col-span-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                        />
                        <input
                          type="datetime-local"
                          value={overrideExpiresAt}
                          onChange={(e) => setOverrideExpiresAt(e.target.value)}
                          title={t('adminRbac.optExpiryTitle')}
                          className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={saving}
                        className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/30 text-xs font-bold whitespace-nowrap"
                      >
                        {t('adminRbac.setOverride')}
                      </button>
                    </form>
                  )}
                </div>
              )}

              {/* Effective Permissions */}
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.effectivePerms')}</h4>
                  <span className="text-xs font-mono tabular-nums text-amber-300">
                    {t('adminRbac.activeCount', { count: userAccessDetail.effectivePermissions.length })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {userAccessDetail.effectivePermissions.length === 0 ? (
                    <span className="text-xs text-slate-500">{t('adminRbac.zeroEffectivePerms')}</span>
                  ) : (
                    userAccessDetail.effectivePermissions.map((code) => (
                      <span
                        key={code}
                        className="px-2 py-1 rounded-md bg-slate-900 border border-slate-700 font-mono text-[11px] text-emerald-300"
                      >
                        {code}
                      </span>
                    ))
                  )}
                </div>
              </div>

              {/* Account Audit & Departmental Timeline */}
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <History className="w-4 h-4 text-amber-400" />
                    <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.userHistoryTitle')}</h4>
                  </div>
                  <span className="text-[11px] font-mono tabular-nums text-slate-400">{userHistory.length}</span>
                </div>

                {userHistory.length === 0 ? (
                  <div className="text-xs text-slate-500 py-2">{t('adminRbac.userHistoryEmpty')}</div>
                ) : (
                  <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                    {userHistory.map((h) => (
                      <div
                        key={`${h.source}-${h.id}`}
                        className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-xs space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono font-bold border ${
                                h.source === 'RBAC'
                                  ? 'bg-amber-950/60 border-amber-800 text-amber-300'
                                  : h.source === 'DEPARTMENT'
                                  ? 'bg-sky-950/60 border-sky-800 text-sky-300'
                                  : 'bg-slate-800 border-slate-700 text-slate-300'
                              }`}
                            >
                              {h.source}
                            </span>
                            <span className="font-mono font-semibold text-white">{h.action}</span>
                          </div>
                          <span className="text-[10px] font-mono tabular-nums text-slate-400">
                            {formatDateTime(h.createdAt)}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-300">{h.summary}</div>
                        {(h.actorEmail || h.reason) && (
                          <div className="text-[10px] text-slate-400">
                            {h.actorEmail ? `${t('adminRbac.colActor')}: ${h.actorEmail}` : ''}
                            {h.actorEmail && h.reason ? ' · ' : ''}
                            {h.reason ? h.reason : ''}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* MODAL: CREATE ACCOUNT (MEMBER | STAFF | CLIENT | ADMINISTRATOR) */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-2xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.createUserBtn')}</h3>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-slate-400 hover:text-white"
                aria-label={t('common.closeModal')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateUser} className="space-y-4">
              {/* Account Type Selector */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  {t('adminRbac.accountTypeLabel')}
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {(creatableAccountTypes.length > 0 ? creatableAccountTypes : (['STAFF'] as AccountType[])).map(
                    (acctType) => (
                      <button
                        key={acctType}
                        type="button"
                        onClick={() => handleSelectCreateType(acctType)}
                        className={`py-2 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                          createAccountType === acctType
                            ? 'bg-amber-500/20 border-amber-500/60 text-amber-300'
                            : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                        }`}
                      >
                        {t(`adminRbac.accountType.${acctType}`)}
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Activation Mode */}
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                  {t('adminRbac.creationModeLabel')}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setCreateMode('PASSWORD')}
                    className={`py-2 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                      createMode === 'PASSWORD'
                        ? 'bg-sky-500/15 border-sky-500/50 text-sky-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                    }`}
                  >
                    {t('adminRbac.creationModePassword')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreateMode('INVITE')}
                    className={`py-2 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                      createMode === 'INVITE'
                        ? 'bg-sky-500/15 border-sky-500/50 text-sky-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                    }`}
                  >
                    {t('adminRbac.creationModeInvite')}
                  </button>
                </div>
                {createMode === 'INVITE' && (
                  <p className="mt-1.5 text-[11px] text-sky-300/90 bg-sky-950/30 border border-sky-900/50 rounded-lg px-2.5 py-1.5">
                    {t('adminRbac.inviteModeHint')}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.firstName')}</label>
                  <input
                    type="text"
                    required
                    value={createFirstName}
                    onChange={(e) => setCreateFirstName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.lastName')}</label>
                  <input
                    type="text"
                    required
                    value={createLastName}
                    onChange={(e) => setCreateLastName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.emailLabel')}</label>
                  <input
                    type="email"
                    required
                    value={createEmail}
                    onChange={(e) => setCreateEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.phoneLabel')}</label>
                  <input
                    type="text"
                    required
                    value={createPhone}
                    onChange={(e) => setCreatePhone(e.target.value)}
                    placeholder="+24381..."
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
              </div>

              {createMode === 'PASSWORD' && (
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.initialPassword')}</label>
                  <div className="relative">
                    <input
                      type={showCreatePassword ? 'text' : 'password'}
                      required
                      minLength={10}
                      value={createPassword}
                      onChange={(e) => setCreatePassword(e.target.value)}
                      className="w-full pl-3 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowCreatePassword((p) => !p)}
                      className="absolute right-2.5 top-2 text-slate-400 hover:text-white"
                      aria-label={showCreatePassword ? t('auth.hidePassword') : t('auth.showPassword')}
                    >
                      {showCreatePassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.countryCodeLabel')}</label>
                  <select
                    value={createCountryCode}
                    onChange={(e) => setCreateCountryCode(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="CD">CD (RDC)</option>
                    <option value="RW">RW (Rwanda)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('auth.city')}</label>
                  <input
                    type="text"
                    value={createCity}
                    onChange={(e) => setCreateCity(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.preferredLangLabel')}</label>
                  <select
                    value={createPreferredLang}
                    onChange={(e) => setCreatePreferredLang(e.target.value as SupportedLanguage)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="fr">Français (FR)</option>
                    <option value="en">English (EN)</option>
                    <option value="ln">Lingala (LN)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.initialStatusLabel')}</label>
                  <select
                    value={createInitialStatus}
                    onChange={(e) => setCreateInitialStatus(e.target.value as 'ACTIVE' | 'SUSPENDED')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="ACTIVE">{tStatus('ACTIVE')}</option>
                    <option value="SUSPENDED">{tStatus('SUSPENDED')}</option>
                  </select>
                </div>
              </div>

              {createAccountType === 'MEMBER' && (
                <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-300">
                  {t('adminRbac.memberDefaultPermsHint')}
                </div>
              )}

              {createAccountType === 'CLIENT' && (
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
                  <div className="text-[11px] text-amber-300/90">{t('adminRbac.clientDefaultPermsHint')}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientBusinessName')}</label>
                      <input
                        type="text"
                        required
                        value={createClientBizName}
                        onChange={(e) => setCreateClientBizName(e.target.value)}
                        placeholder="Kinshasa Insights SARL"
                        className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientTypeLabel')}</label>
                      <select
                        value={createClientType}
                        onChange={(e) => setCreateClientType(e.target.value as 'BUSINESS' | 'INDIVIDUAL')}
                        className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                      >
                        <option value="BUSINESS">{t('auth.clientTypeBusiness')}</option>
                        <option value="INDIVIDUAL">{t('auth.clientTypeIndividual')}</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientCountryLabel')}</label>
                    <input
                      type="text"
                      value={createClientCountry}
                      onChange={(e) => setCreateClientCountry(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientBusinessDesc')}</label>
                    <textarea
                      rows={2}
                      value={createClientDesc}
                      onChange={(e) => setCreateClientDesc(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                    />
                  </div>
                  {(isSuperAdmin || can('clients.manage')) && (
                    <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={createClientVerifyNow}
                        onChange={(e) => setCreateClientVerifyNow(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-950 text-amber-400"
                      />
                      <span>{t('adminRbac.clientVerifyNow')}</span>
                    </label>
                  )}
                </div>
              )}

              {(createAccountType === 'STAFF' || createAccountType === 'ADMINISTRATOR') && (
                <>
                  {canAssignDepartments && departments.length > 0 && (
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.departmentOptional')}</label>
                      <select
                        value={createDeptId}
                        onChange={(e) => setCreateDeptId(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                      >
                        <option value="">{t('adminRbac.noDept')}</option>
                        {departments
                          .filter((d) => d.isActive)
                          .map((d) => (
                            <option key={d.id} value={d.id}>
                              {getDeptLabel(d)} ({d.code})
                            </option>
                          ))}
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.initialRoles')}</label>
                    <div className="max-h-40 overflow-y-auto p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5">
                      {(delegationOptions?.assignableRoles || [])
                        .filter((r) => {
                          if (createAccountType === 'ADMINISTRATOR') {
                            return r.id === 'ROLE_ADMIN' || r.id === 'ROLE_SUPER_ADMIN';
                          }
                          return !['ROLE_MEMBER', 'ROLE_CLIENT', 'ROLE_ADMIN', 'ROLE_SUPER_ADMIN'].includes(
                            r.id
                          );
                        })
                        .map((r) => (
                          <label
                            key={r.id}
                            className={`flex items-center justify-between gap-2 text-xs ${
                              r.canAssign ? 'text-slate-200 cursor-pointer' : 'text-slate-500 cursor-not-allowed'
                            }`}
                            title={r.blockReason || undefined}
                          >
                            <span className="flex items-center gap-2">
                              <input
                                type="checkbox"
                                disabled={!r.canAssign}
                                checked={createRoleIds.includes(r.id)}
                                onChange={() =>
                                  setCreateRoleIds((prev) =>
                                    prev.includes(r.id) ? prev.filter((id) => id !== r.id) : [...prev, r.id]
                                  )
                                }
                                className="rounded border-slate-600 bg-slate-950 text-amber-400 disabled:opacity-40"
                              />
                              <span>{r.roleName}</span>
                              <span className="font-mono text-[10px] text-slate-400">({r.id})</span>
                            </span>
                            {!r.canAssign && (
                              <span className="text-[10px] font-mono text-slate-500 flex items-center gap-1">
                                <Lock className="w-3 h-3" />
                                <span>{t('adminRbac.noPermissionDelegate')}</span>
                              </span>
                            )}
                          </label>
                        ))}
                    </div>
                  </div>
                </>
              )}

              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={createReason}
                  onChange={(e) => setCreateReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl disabled:opacity-50"
                >
                  {saving ? t('common.saving') : t('adminRbac.createUserBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT USER PROFILE */}
      {editingProfileUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.editProfileTitle', { email: editingProfileUser.email })}
              </h3>
              <button
                type="button"
                onClick={() => setEditingProfileUser(null)}
                className="text-slate-400 hover:text-white"
                aria-label={t('common.closeModal')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveProfile} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.firstName')}</label>
                  <input
                    type="text"
                    required
                    value={editFirstName}
                    onChange={(e) => setEditFirstName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.lastName')}</label>
                  <input
                    type="text"
                    required
                    value={editLastName}
                    onChange={(e) => setEditLastName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.phoneLabel')}</label>
                <input
                  type="text"
                  required
                  value={editPhone}
                  onChange={(e) => setEditPhone(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('auth.city')}</label>
                  <input
                    type="text"
                    value={editCity}
                    onChange={(e) => setEditCity(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.countryCodeLabel')}</label>
                  <select
                    value={editCountryCode}
                    onChange={(e) => setEditCountryCode(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="CD">CD</option>
                    <option value="RW">RW</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.preferredLangLabel')}</label>
                  <select
                    value={editPreferredLang}
                    onChange={(e) => setEditPreferredLang(e.target.value as SupportedLanguage)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="fr">FR</option>
                    <option value="en">EN</option>
                    <option value="ln">LN</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={editProfileReason}
                  onChange={(e) => setEditProfileReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingProfileUser(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl"
                >
                  {saving ? t('common.saving') : t('adminRbac.saveChanges')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: STATUS CHANGE CONFIRMATION */}
      {statusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.statusModalTitle', { status: tStatus(statusModal.nextStatus) })}
              </h3>
            </div>
            <p className="text-xs text-slate-300">
              {t('adminRbac.statusModalDesc', {
                name: statusModal.fullName,
                status: tStatus(statusModal.nextStatus),
              })}
            </p>
            <form onSubmit={handleConfirmStatusChange} className="space-y-3">
              <input
                type="text"
                required
                minLength={3}
                value={statusReason}
                onChange={(e) => setStatusReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setStatusModal(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className={`px-4 py-2 text-xs font-bold rounded-xl ${
                    statusModal.nextStatus === 'ACTIVE'
                      ? 'text-emerald-950 bg-emerald-400 hover:bg-emerald-300'
                      : 'text-white bg-red-600 hover:bg-red-500'
                  }`}
                >
                  {saving ? t('common.saving') : t('common.confirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: INITIATE PASSWORD RESET CONFIRMATION */}
      {resetPasswordModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-sky-300">
              <KeyRound className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.initiateResetTitle')}</h3>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              {t('adminRbac.initiateResetDesc', { email: resetPasswordModal.email })}
            </p>
            <form onSubmit={handleConfirmInitiatePasswordReset} className="space-y-3">
              <input
                type="text"
                required
                minLength={3}
                value={resetPasswordReason}
                onChange={(e) => setResetPasswordReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setResetPasswordModal(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-bold text-sky-950 bg-sky-400 hover:bg-sky-300 rounded-xl"
                >
                  {saving ? t('common.saving') : t('adminRbac.initiateResetConfirmBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: REVOKE ROLE CONFIRMATION */}
      {revokeRoleModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-red-400">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.revokeRoleTitle')}</h3>
            </div>
            <p className="text-xs text-slate-300">
              {revokeRoleModal.roleName} (<span className="font-mono">{revokeRoleModal.roleId}</span>)
            </p>
            <form onSubmit={handleConfirmRevokeRole} className="space-y-3">
              <input
                type="text"
                required
                minLength={3}
                value={revokeRoleReason}
                onChange={(e) => setRevokeRoleReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRevokeRoleModal(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded-xl"
                >
                  {saving ? t('common.saving') : t('adminRbac.revokeBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: REVOKE OVERRIDE CONFIRMATION */}
      {revokeOverrideModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-red-400">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.revokeOverrideTitle')}</h3>
            </div>
            <p className="text-xs font-mono text-amber-300">{revokeOverrideModal.permissionCode}</p>
            <form onSubmit={handleConfirmRevokeOverride} className="space-y-3">
              <input
                type="text"
                required
                minLength={3}
                value={revokeOverrideReason}
                onChange={(e) => setRevokeOverrideReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRevokeOverrideModal(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded-xl"
                >
                  {saving ? t('common.saving') : t('adminRbac.revokeBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
