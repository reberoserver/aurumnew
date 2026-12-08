import React, { useState, useEffect, useMemo } from 'react';
import {
  ShieldCheck,
  KeyRound,
  Users,
  History,
  Plus,
  Edit3,
  Power,
  Check,
  X,
  Lock,
  Search,
  UserPlus,
  RefreshCw,
  AlertTriangle,
  ShieldAlert,
  Network,
  Building2,
  Eye,
  EyeOff,
  Clock,
  UserCog,
  Ban,
  CheckCircle2,
  PauseCircle,
} from 'lucide-react';
import type {
  User,
  AccountType,
  RbacRole,
  RbacPermission,
  RbacUserSummary,
  RbacUserAccessDetail,
  RbacDelegationOptions,
  RbacUserHistoryEntry,
  RbacDepartment,
  RbacDepartmentMember,
  RbacDepartmentHistoryEntry,
  AdminRbacAuditLog,
} from '../types.ts';
import type { SupportedLanguage } from '../config/market.ts';
import { MARKET_CONFIG } from '../config/market.ts';
import { api } from '../api.ts';
import { usePermissions } from '../hooks/usePermissions.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';

interface AdminRolesPermissionsTabProps {
  currentUser: User;
  onBanner: (banner: { type: 'success' | 'error'; text: string } | null) => void;
  onRbacUpdated?: () => Promise<any> | void;
  initialSubTab?: RbacSubTab;
  lockToUserManagement?: boolean;
}

export type RbacSubTab = 'ROLES' | 'MATRIX' | 'USERS' | 'DEPARTMENTS' | 'AUDIT';

export const AdminRolesPermissionsTab: React.FC<AdminRolesPermissionsTabProps> = ({
  currentUser,
  onBanner,
  onRbacUpdated,
  initialSubTab,
  lockToUserManagement = false,
}) => {
  const { t, language, tStatus, formatDateTime } = useLanguage();
  const { can, canAny, canAll, isSuperAdmin, permissionSet } = usePermissions(currentUser);

  const [delegationOptions, setDelegationOptions] = useState<RbacDelegationOptions | null>(null);

  const canViewRolesOrMatrix = canAny(['roles.view', 'roles.manage', 'permissions.view', 'permissions.manage']);
  const canManageRoles = can('roles.manage');
  const canAssignAnyRole = canAny([
    'roles.manage',
    'roles.assign_operational',
    'roles.assign_financial',
    'roles.assign_compliance',
    'roles.assign_administrative',
  ]);
  const canManagePermissions = can('permissions.manage');
  const canEditMatrix = canAll(['roles.manage', 'permissions.manage']);
  const creatableAccountTypes: AccountType[] = delegationOptions?.creatableAccountTypes || [];
  const hasCreateUserPerm = canAny([
    'users.create',
    'users.create_member',
    'users.create_staff',
    'users.create_client',
    'users.create_admin',
  ]);
  const canCreateUsers = hasCreateUserPerm && (!delegationOptions || creatableAccountTypes.length > 0);
  const canUpdateUsers = delegationOptions ? delegationOptions.canUpdateUsers : can('users.update');
  const canSuspendUsers = delegationOptions ? delegationOptions.canSuspendUsers : can('users.suspend');
  const canManageOverridesEffective = delegationOptions
    ? delegationOptions.canManageOverrides
    : canManagePermissions;
  const canViewUsers = canAny([
    'users.view',
    'roles.view',
    'permissions.view',
    'users.create',
    'users.create_member',
    'users.create_staff',
    'users.create_client',
    'users.create_admin',
  ]);
  const canViewAudit = canAny(['audit_logs.view', 'roles.view', 'permissions.view']);
  const canViewDepartments = canAny(['departments.view', 'departments.manage', 'departments.assign']);
  const canManageDepartments = can('departments.manage');
  const canAssignDepartments = delegationOptions
    ? delegationOptions.canAssignDepartments
    : canAny(['departments.assign', 'departments.manage']);

  const [subTab, setSubTab] = useState<RbacSubTab>(
    lockToUserManagement ? 'USERS' : initialSubTab || (canViewRolesOrMatrix ? 'ROLES' : 'USERS')
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [roles, setRoles] = useState<RbacRole[]>([]);
  const [permissions, setPermissions] = useState<RbacPermission[]>([]);
  const [groupedPermissions, setGroupedPermissions] = useState<Record<string, RbacPermission[]>>({});
  const [users, setUsers] = useState<RbacUserSummary[]>([]);
  const [departments, setDepartments] = useState<RbacDepartment[]>([]);
  const [departmentHistory, setDepartmentHistory] = useState<RbacDepartmentHistoryEntry[]>([]);
  const [historyScope, setHistoryScope] = useState<'SELECTED' | 'ALL'>('SELECTED');
  const [auditLogs, setAuditLogs] = useState<AdminRbacAuditLog[]>([]);

  // Roles filter & modals
  const [roleSearch, setRoleSearch] = useState('');
  const [showCreateRoleModal, setShowCreateRoleModal] = useState(false);
  const [newRoleCode, setNewRoleCode] = useState('');
  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleDescription, setNewRoleDescription] = useState('');
  const [newRolePermIds, setNewRolePermIds] = useState<string[]>([]);
  const [newRoleReason, setNewRoleReason] = useState('');

  const [editingRole, setEditingRole] = useState<RbacRole | null>(null);
  const [editRoleName, setEditRoleName] = useState('');
  const [editRoleDesc, setEditRoleDesc] = useState('');
  const [editRoleReason, setEditRoleReason] = useState('');

  const [toggleStatusModal, setToggleStatusModal] = useState<{ role: RbacRole; nextActive: boolean } | null>(null);
  const [toggleStatusReason, setToggleStatusReason] = useState('');

  // Permission Matrix state
  const [selectedMatrixRoleId, setSelectedMatrixRoleId] = useState<string>('');
  const [matrixDraftCodes, setMatrixDraftCodes] = useState<string[]>([]);
  const [matrixModuleFilter, setMatrixModuleFilter] = useState<string>('ALL');
  const [matrixSearch, setMatrixSearch] = useState('');
  const [matrixConfirmOpen, setMatrixConfirmOpen] = useState(false);
  const [matrixSaveReason, setMatrixSaveReason] = useState('');

  // Users & Overrides state
  const [userSearch, setUserSearch] = useState('');
  const [staffOnly, setStaffOnly] = useState(false);
  const [userAccountTypeFilter, setUserAccountTypeFilter] = useState<'ALL' | AccountType>('ALL');
  const [userStatusFilter, setUserStatusFilter] = useState<'ALL' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED'>('ALL');
  const [userDeptFilter, setUserDeptFilter] = useState<string>('ALL');
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [userAccessDetail, setUserAccessDetail] = useState<RbacUserAccessDetail | null>(null);
  const [userHistory, setUserHistory] = useState<RbacUserHistoryEntry[]>([]);
  const [userHistoryLoading, setUserHistoryLoading] = useState(false);
  const [assignRoleId, setAssignRoleId] = useState('');
  const [assignRoleReason, setAssignRoleReason] = useState('');
  const [assignRoleExpiresAt, setAssignRoleExpiresAt] = useState('');
  const [revokeRoleModal, setRevokeRoleModal] = useState<{ roleId: string; roleName: string } | null>(null);
  const [revokeRoleReason, setRevokeRoleReason] = useState('');

  const [overridePermCode, setOverridePermCode] = useState('');
  const [overrideEffect, setOverrideEffect] = useState<'ALLOW' | 'DENY'>('DENY');
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideExpiresAt, setOverrideExpiresAt] = useState('');
  const [revokeOverrideModal, setRevokeOverrideModal] = useState<{ permissionCode: string } | null>(null);
  const [revokeOverrideReason, setRevokeOverrideReason] = useState('');

  // Edit User Profile Modal state
  const [editingUserProfile, setEditingUserProfile] = useState<RbacUserSummary | null>(null);
  const [editFirstName, setEditFirstName] = useState('');
  const [editLastName, setEditLastName] = useState('');
  const [editPhoneNumber, setEditPhoneNumber] = useState('');
  const [editCity, setEditCity] = useState('');
  const [editCountryCode, setEditCountryCode] = useState<string>(MARKET_CONFIG.countryCode);
  const [editPreferredLang, setEditPreferredLang] = useState<SupportedLanguage>(MARKET_CONFIG.defaultLanguage);
  const [editProfileReason, setEditProfileReason] = useState('');

  // Status Change Modal state
  const [statusChangeModal, setStatusChangeModal] = useState<{
    userId: string;
    fullName: string;
    currentStatus: string;
    nextStatus: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  } | null>(null);
  const [statusChangeReason, setStatusChangeReason] = useState('');

  // User department assignment inside USERS detail
  const [assignDeptId, setAssignDeptId] = useState<string>('');
  const [assignSupervisorId, setAssignSupervisorId] = useState<string>('');
  const [assignDeptReason, setAssignDeptReason] = useState<string>('');

  // Departments subtab states
  const [selectedDeptId, setSelectedDeptId] = useState<string>('');
  const [deptMembersData, setDeptMembersData] = useState<{
    department: RbacDepartment;
    members: RbacDepartmentMember[];
  } | null>(null);
  const [showCreateDeptModal, setShowCreateDeptModal] = useState(false);
  const [newDeptCode, setNewDeptCode] = useState('');
  const [newDeptName, setNewDeptName] = useState('');
  const [newDeptNameFr, setNewDeptNameFr] = useState('');
  const [newDeptNameEn, setNewDeptNameEn] = useState('');
  const [newDeptDescription, setNewDeptDescription] = useState('');
  const [newDeptManagerId, setNewDeptManagerId] = useState('');
  const [newDeptReason, setNewDeptReason] = useState('');

  const [editingDept, setEditingDept] = useState<RbacDepartment | null>(null);
  const [editDeptName, setEditDeptName] = useState('');
  const [editDeptNameFr, setEditDeptNameFr] = useState('');
  const [editDeptNameEn, setEditDeptNameEn] = useState('');
  const [editDeptDescription, setEditDeptDescription] = useState('');
  const [editDeptManagerId, setEditDeptManagerId] = useState('');
  const [editDeptActive, setEditDeptActive] = useState(true);
  const [editDeptReason, setEditDeptReason] = useState('');

  // Multi-type Account Creation Modal
  const [showCreateStaffModal, setShowCreateStaffModal] = useState(false);
  const [createAccountType, setCreateAccountType] = useState<AccountType>('STAFF');
  const [createMode, setCreateMode] = useState<'PASSWORD' | 'INVITE'>('PASSWORD');
  const [showCreatePassword, setShowCreatePassword] = useState(false);
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPhone, setStaffPhone] = useState('+243');
  const [staffFirstName, setStaffFirstName] = useState('');
  const [staffLastName, setStaffLastName] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [staffRoleIds, setStaffRoleIds] = useState<string[]>(['ROLE_OPERATIONS_OFFICER']);
  const [staffDepartmentId, setStaffDepartmentId] = useState('');
  const [staffCountryCode, setStaffCountryCode] = useState<string>(MARKET_CONFIG.countryCode);
  const [staffCity, setStaffCity] = useState<string>(MARKET_CONFIG.launchCity);
  const [staffPreferredLang, setStaffPreferredLang] = useState<SupportedLanguage>(MARKET_CONFIG.defaultLanguage);
  const [staffInitialStatus, setStaffInitialStatus] = useState<'ACTIVE' | 'SUSPENDED'>('ACTIVE');
  const [clientBusinessName, setClientBusinessName] = useState('');
  const [clientType, setClientType] = useState<'BUSINESS' | 'INDIVIDUAL'>('BUSINESS');
  const [clientCountry, setClientCountry] = useState<string>(MARKET_CONFIG.countryNameEn);
  const [clientBusinessDesc, setClientBusinessDesc] = useState('');
  const [clientVerifyNow, setClientVerifyNow] = useState(false);
  const [staffReason, setStaffReason] = useState('');

  const [rosterAssignUserId, setRosterAssignUserId] = useState('');
  const [rosterAssignSupervisorId, setRosterAssignSupervisorId] = useState('');
  const [rosterAssignReason, setRosterAssignReason] = useState('');

  // Audit filter
  const [auditModuleFilter, setAuditModuleFilter] = useState('');

  useEffect(() => {
    if (lockToUserManagement) {
      setSubTab('USERS');
    } else if (initialSubTab) {
      setSubTab(initialSubTab);
    } else if (!canViewRolesOrMatrix && canViewUsers) {
      setSubTab('USERS');
    }
  }, [initialSubTab, lockToUserManagement, canViewRolesOrMatrix, canViewUsers]);

  const getDeptLabel = (d?: { name?: string | null; nameFr?: string | null; nameEn?: string | null; nameLn?: string | null } | null): string => {
    if (!d) return '';
    if (language === 'en') return d.nameEn || d.name || d.nameFr || '';
    if (language === 'ln') return d.nameLn || d.nameFr || d.name || d.nameEn || '';
    return d.nameFr || d.name || d.nameEn || '';
  };

  const loadDepartmentHistory = async (deptIdArg?: string, scopeArg = historyScope) => {
    if (!canViewDepartments) return;
    try {
      const targetId = scopeArg === 'SELECTED' && deptIdArg ? deptIdArg : undefined;
      const res = await api.adminGetDepartmentHistory({ departmentId: targetId, limit: 40 });
      setDepartmentHistory(res.history || []);
    } catch {
      // Ignore silent background history refresh errors
    }
  };

  const loadDepartmentMembers = async (deptId: string) => {
    setSelectedDeptId(deptId);
    try {
      const [res] = await Promise.all([
        api.adminGetDepartmentMembers(deptId),
        loadDepartmentHistory(deptId, historyScope),
      ]);
      setDeptMembersData(res);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || 'Failed to load department roster.' });
    }
  };

  const loadAllRbacData = async () => {
    setLoading(true);
    try {
      const [rolesRes, permsRes, deptsRes, delRes] = await Promise.all([
        canViewRolesOrMatrix
          ? api.adminGetRbacRoles().catch(() => ({ roles: [] as RbacRole[] }))
          : Promise.resolve({ roles: [] as RbacRole[] }),
        canViewRolesOrMatrix || canManageOverridesEffective
          ? api.adminGetRbacPermissions().catch(() => ({ permissions: [], groupedByModule: {} }))
          : Promise.resolve({ permissions: [] as RbacPermission[], groupedByModule: {} as Record<string, RbacPermission[]> }),
        canViewDepartments || canViewUsers || hasCreateUserPerm
          ? api.adminGetDepartments().catch(() => ({ departments: [] as RbacDepartment[] }))
          : Promise.resolve({ departments: [] as RbacDepartment[] }),
        api.adminGetRbacDelegationOptions().catch(() => null),
      ]);
      const loadedRoles = rolesRes.roles || [];
      const loadedDepts = deptsRes.departments || [];
      setRoles(loadedRoles);
      setPermissions(permsRes.permissions || []);
      setGroupedPermissions(permsRes.groupedByModule || {});
      setDepartments(loadedDepts);
      setDelegationOptions(delRes);

      if (canViewDepartments && !lockToUserManagement) {
        if (loadedDepts.length > 0 && !selectedDeptId) {
          loadDepartmentMembers(loadedDepts[0].id);
        } else if (selectedDeptId) {
          loadDepartmentMembers(selectedDeptId);
        } else {
          loadDepartmentHistory(undefined, 'ALL');
        }
      }

      if (loadedRoles.length > 0) {
        const activeTarget =
          loadedRoles.find((r) => r.id === selectedMatrixRoleId) ||
          loadedRoles.find((r) => r.id === 'ROLE_FINANCE_OFFICER') ||
          loadedRoles[0];
        setSelectedMatrixRoleId(activeTarget.id);
        setMatrixDraftCodes(activeTarget.permissionCodes || []);
      }

      const assignablePool = delRes?.assignableRoles?.filter((r) => r.canAssign) || [];
      if (!assignRoleId) {
        if (assignablePool.length > 0) {
          const preferred =
            assignablePool.find((r) => r.id !== 'ROLE_SUPER_ADMIN' && r.id !== 'ROLE_MEMBER') ||
            assignablePool[0];
          setAssignRoleId(preferred.id);
        } else if (loadedRoles.length > 0) {
          const defaultAssign = loadedRoles.find((r) => r.isActive && r.id !== 'ROLE_SUPER_ADMIN') || loadedRoles[0];
          setAssignRoleId(defaultAssign.id);
        }
      }

      if ((permsRes.permissions || []).length > 0 && !overridePermCode) {
        setOverridePermCode(permsRes.permissions[0].code);
      }

      if (canViewUsers || canAssignDepartments) {
        const usersRes = await api
          .adminGetRbacUsers({
            search: userSearch || undefined,
            staffOnly,
            accountType: userAccountTypeFilter,
            status: userStatusFilter,
            departmentId: userDeptFilter,
          })
          .catch(() => ({ users: [] as RbacUserSummary[] }));
        setUsers(usersRes.users || []);
      }

      if (canViewAudit && !lockToUserManagement) {
        const auditRes = await api
          .adminGetRbacAuditLogs({ limit: 120, module: auditModuleFilter || undefined })
          .catch(() => ({ logs: [] as AdminRbacAuditLog[] }));
        setAuditLogs(auditRes.logs || []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAllRbacData();
  }, []);

  useEffect(() => {
    if (!canViewDepartments || lockToUserManagement) return;
    loadDepartmentHistory(selectedDeptId || undefined, historyScope);
  }, [historyScope]);

  useEffect(() => {
    if (!canViewUsers && !canAssignDepartments) return;
    const handle = setTimeout(() => {
      api
        .adminGetRbacUsers({
          search: userSearch || undefined,
          staffOnly,
          accountType: userAccountTypeFilter,
          status: userStatusFilter,
          departmentId: userDeptFilter,
        })
        .then((res) => setUsers(res.users || []))
        .catch(() => {});
    }, 200);
    return () => clearTimeout(handle);
  }, [userSearch, staffOnly, userAccountTypeFilter, userStatusFilter, userDeptFilter]);

  useEffect(() => {
    if (!canViewAudit || lockToUserManagement) return;
    api
      .adminGetRbacAuditLogs({ limit: 120, module: auditModuleFilter || undefined })
      .then((res) => setAuditLogs(res.logs || []))
      .catch(() => {});
  }, [auditModuleFilter]);

  const loadSelectedUserDetail = async (userId: string) => {
    setSelectedUserId(userId);
    setUserHistoryLoading(true);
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
      setUserHistoryLoading(false);
    }
  };

  const selectedMatrixRole = useMemo(
    () => roles.find((r) => r.id === selectedMatrixRoleId) || null,
    [roles, selectedMatrixRoleId]
  );

  const handleSelectMatrixRole = (role: RbacRole) => {
    setSelectedMatrixRoleId(role.id);
    setMatrixDraftCodes([...(role.permissionCodes || [])]);
  };

  const toggleDraftPermission = (code: string) => {
    if (!canEditMatrix || !selectedMatrixRole) return;
    if (selectedMatrixRole.id === 'ROLE_SUPER_ADMIN' && !isSuperAdmin) return;
    if (selectedMatrixRole.id === 'ROLE_SUPER_ADMIN' && ['roles.view', 'roles.manage', 'permissions.view', 'permissions.manage'].includes(code)) {
      return;
    }
    if (!isSuperAdmin && !permissionSet.has(code)) return;

    setMatrixDraftCodes((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const matrixHasChanges = useMemo(() => {
    if (!selectedMatrixRole) return false;
    const orig = [...(selectedMatrixRole.permissionCodes || [])].sort();
    const draft = [...matrixDraftCodes].sort();
    if (orig.length !== draft.length) return true;
    return orig.some((v, idx) => v !== draft[idx]);
  }, [selectedMatrixRole, matrixDraftCodes]);

  const handleConfirmMatrixSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMatrixRole) return;
    if (matrixSaveReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminUpdateRolePermissions(selectedMatrixRole.id, {
        permissionCodes: matrixDraftCodes,
        reason: matrixSaveReason.trim(),
      });
      onBanner({
        type: 'success',
        text: t('adminRbac.matrixUpdatedMsg', {
          count: matrixDraftCodes.length,
          name: selectedMatrixRole.roleName,
        }),
      });
      setMatrixConfirmOpen(false);
      setMatrixSaveReason('');
      await loadAllRbacData();
      if (onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleCreateRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newRoleCode.trim().length < 2 || newRoleName.trim().length < 2) {
      onBanner({ type: 'error', text: t('adminRbac.roleCodeNameRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminCreateRbacRole({
        roleCode: newRoleCode.trim(),
        roleName: newRoleName.trim(),
        description: newRoleDescription.trim(),
        permissionIds: newRolePermIds,
        reason: newRoleReason.trim() || 'Created custom role via Admin RBAC Console',
      });
      onBanner({ type: 'success', text: t('adminRbac.roleCreatedMsg', { name: newRoleName.trim() }) });
      setShowCreateRoleModal(false);
      setNewRoleCode('');
      setNewRoleName('');
      setNewRoleDescription('');
      setNewRolePermIds([]);
      setNewRoleReason('');
      await loadAllRbacData();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleEditRoleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRole) return;
    setSaving(true);
    try {
      await api.adminUpdateRbacRole(editingRole.id, {
        roleName: editingRole.isSystemRole ? undefined : editRoleName.trim(),
        description: editRoleDesc.trim(),
        reason: editRoleReason.trim() || 'Updated role metadata',
      });
      onBanner({ type: 'success', text: t('adminRbac.roleUpdatedMsg', { code: editingRole.roleCode }) });
      setEditingRole(null);
      await loadAllRbacData();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmToggleStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!toggleStatusModal) return;
    setSaving(true);
    try {
      await api.adminToggleRbacRoleStatus(toggleStatusModal.role.id, {
        isActive: toggleStatusModal.nextActive,
        reason:
          toggleStatusReason.trim() ||
          (toggleStatusModal.nextActive ? 'Role activated' : 'Role deactivated'),
      });
      onBanner({
        type: 'success',
        text: t('adminRbac.roleStatusUpdatedMsg', {
          name: toggleStatusModal.role.roleName,
          status: toggleStatusModal.nextActive ? tStatus('ACTIVE') : tStatus('INACTIVE'),
        }),
      });
      setToggleStatusModal(null);
      setToggleStatusReason('');
      await loadAllRbacData();
      if (onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleAssignRoleToUser = async (e: React.FormEvent) => {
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
      await loadSelectedUserDetail(selectedUserId);
      await loadAllRbacData();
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
        revokeRoleReason.trim() || 'Revoked via RBAC console'
      );
      onBanner({ type: 'success', text: t('adminRbac.roleRevokedMsg', { roleId: revokeRoleModal.roleId }) });
      setRevokeRoleModal(null);
      setRevokeRoleReason('');
      await loadSelectedUserDetail(selectedUserId);
      await loadAllRbacData();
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
      await loadSelectedUserDetail(selectedUserId);
      await loadAllRbacData();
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
        revokeOverrideReason.trim() || 'Override revoked by administrator'
      );
      onBanner({ type: 'success', text: t('adminRbac.overrideRevokedMsg', { code: revokeOverrideModal.permissionCode }) });
      setRevokeOverrideModal(null);
      setRevokeOverrideReason('');
      await loadSelectedUserDetail(selectedUserId);
      await loadAllRbacData();
      if (selectedUserId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const defaultRolesForAccountType = (accountType: AccountType): string[] => {
    if (accountType === 'MEMBER') return ['ROLE_MEMBER'];
    if (accountType === 'CLIENT') return ['ROLE_CLIENT'];
    const pool = delegationOptions?.assignableRoles || [];
    if (accountType === 'ADMINISTRATOR') {
      const adminRole = pool.find(
        (r) => r.canAssign && (r.id === 'ROLE_ADMIN' || r.id === 'ROLE_SUPER_ADMIN')
      );
      return adminRole ? [adminRole.id] : ['ROLE_ADMIN'];
    }
    const staffRole = pool.find(
      (r) =>
        r.canAssign &&
        !['ROLE_MEMBER', 'ROLE_CLIENT', 'ROLE_ADMIN', 'ROLE_SUPER_ADMIN'].includes(r.id)
    );
    return staffRole ? [staffRole.id] : ['ROLE_OPERATIONS_OFFICER'];
  };

  const handleSelectCreateAccountType = (nextType: AccountType) => {
    setCreateAccountType(nextType);
    setStaffRoleIds(defaultRolesForAccountType(nextType));
    if (nextType === 'MEMBER' || nextType === 'CLIENT') {
      setStaffDepartmentId('');
    }
  };

  const openCreateAccountModal = () => {
    const allowed = creatableAccountTypes.length > 0 ? creatableAccountTypes : (['STAFF'] as AccountType[]);
    const initialType: AccountType = allowed.includes('STAFF') ? 'STAFF' : allowed[0];
    setCreateAccountType(initialType);
    setCreateMode('PASSWORD');
    setShowCreatePassword(false);
    setStaffEmail('');
    setStaffPhone('+243');
    setStaffFirstName('');
    setStaffLastName('');
    setStaffPassword('');
    setStaffRoleIds(defaultRolesForAccountType(initialType));
    setStaffDepartmentId('');
    setStaffCountryCode(MARKET_CONFIG.countryCode);
    setStaffCity(MARKET_CONFIG.launchCity);
    setStaffPreferredLang(language);
    setStaffInitialStatus('ACTIVE');
    setClientBusinessName('');
    setClientType('BUSINESS');
    setClientCountry(MARKET_CONFIG.countryNameEn);
    setClientBusinessDesc('');
    setClientVerifyNow(false);
    setStaffReason('');
    setShowCreateStaffModal(true);
  };

  const handleCreateStaffUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createMode === 'PASSWORD' && staffPassword.length < 10) {
      onBanner({ type: 'error', text: t('adminRbac.staffPasswordMin') });
      return;
    }
    if (staffRoleIds.length === 0) {
      onBanner({ type: 'error', text: t('adminRbac.staffRoleRequired') });
      return;
    }
    setSaving(true);
    try {
      const res = await api.adminCreateStaffUser({
        email: staffEmail.trim(),
        phoneNumber: staffPhone.trim(),
        creationMode: createMode,
        password: createMode === 'PASSWORD' ? staffPassword : undefined,
        firstName: staffFirstName.trim(),
        lastName: staffLastName.trim(),
        accountType: createAccountType,
        roleIds: staffRoleIds,
        departmentId:
          createAccountType === 'STAFF' || createAccountType === 'ADMINISTRATOR'
            ? staffDepartmentId || undefined
            : undefined,
        status: staffInitialStatus,
        countryCode: staffCountryCode,
        city: staffCity.trim() || MARKET_CONFIG.launchCity,
        preferredLanguage: staffPreferredLang,
        ...(createAccountType === 'CLIENT'
          ? {
              businessName: clientBusinessName.trim() || `${staffFirstName.trim()} ${staffLastName.trim()}`,
              clientType,
              country: clientCountry.trim() || MARKET_CONFIG.countryNameEn,
              businessDescription: clientBusinessDesc.trim(),
              verifyClient: clientVerifyNow,
            }
          : {}),
        reason: staffReason.trim() || `Provisioned ${createAccountType} via Administration → User Management`,
      });
      onBanner({
        type: 'success',
        text: res.inviteIssued
          ? t('adminRbac.userInviteCreatedMsg', { email: res.user.email })
          : t('adminRbac.userCreatedMsg', { email: res.user.email }),
      });
      setShowCreateStaffModal(false);
      setStaffEmail('');
      setStaffPhone('+243');
      setStaffFirstName('');
      setStaffLastName('');
      setStaffPassword('');
      setStaffDepartmentId('');
      setStaffReason('');
      await loadAllRbacData();
      if (res.user.id) {
        setSubTab('USERS');
        await loadSelectedUserDetail(res.user.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const openEditUserProfileModal = (summary: RbacUserSummary) => {
    setEditingUserProfile(summary);
    setEditFirstName(summary.firstName || summary.fullName.split(' ')[0] || '');
    setEditLastName(summary.lastName || summary.fullName.split(' ').slice(1).join(' ') || '');
    setEditPhoneNumber(summary.phoneNumber || '');
    setEditCity(summary.city || MARKET_CONFIG.launchCity);
    setEditCountryCode(summary.countryCode || MARKET_CONFIG.countryCode);
    setEditPreferredLang((summary.preferredLanguage as SupportedLanguage) || MARKET_CONFIG.defaultLanguage);
    setEditProfileReason('');
  };

  const handleSaveUserProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUserProfile) return;
    setSaving(true);
    try {
      await api.adminUpdateRbacUser(editingUserProfile.id, {
        firstName: editFirstName.trim(),
        lastName: editLastName.trim(),
        phoneNumber: editPhoneNumber.trim(),
        city: editCity.trim(),
        countryCode: editCountryCode,
        preferredLanguage: editPreferredLang,
        reason: editProfileReason.trim() || 'Administrative profile update',
      });
      onBanner({ type: 'success', text: t('adminRbac.userUpdatedMsg', { email: editingUserProfile.email }) });
      const targetId = editingUserProfile.id;
      setEditingUserProfile(null);
      await loadAllRbacData();
      await loadSelectedUserDetail(targetId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmUserStatusChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!statusChangeModal) return;
    if (statusChangeReason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminUpdateRbacUserStatus(statusChangeModal.userId, {
        status: statusChangeModal.nextStatus,
        reason: statusChangeReason.trim(),
      });
      onBanner({
        type: 'success',
        text: t('adminRbac.userStatusUpdatedMsg', {
          name: statusChangeModal.fullName,
          status: tStatus(statusChangeModal.nextStatus),
        }),
      });
      const targetId = statusChangeModal.userId;
      setStatusChangeModal(null);
      setStatusChangeReason('');
      await loadAllRbacData();
      await loadSelectedUserDetail(targetId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleAssignUserDepartment = async (e: React.FormEvent, targetId: string, deptId: string | null, supId: string | null, reason: string) => {
    e.preventDefault();
    if (!targetId) return;
    if (reason.trim().length < 3) {
      onBanner({ type: 'error', text: t('adminRbac.reasonRequired') });
      return;
    }
    setSaving(true);
    try {
      await api.adminAssignUserDepartment(targetId, {
        departmentId: deptId || null,
        supervisorUserId: supId || null,
        reason: reason.trim(),
      });
      onBanner({ type: 'success', text: t('adminRbac.deptAssigned') });
      setRosterAssignReason('');
      setAssignDeptReason('');
      if (selectedUserId === targetId) {
        await loadSelectedUserDetail(targetId);
      }
      if (selectedDeptId) {
        await loadDepartmentMembers(selectedDeptId);
      }
      await loadAllRbacData();
      if (targetId === currentUser.id && onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleCreateDepartment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newDeptCode.trim().length < 2 || newDeptName.trim().length < 2) {
      onBanner({ type: 'error', text: t('adminRbac.deptCodeNameRequired') });
      return;
    }
    setSaving(true);
    try {
      const res = await api.adminCreateDepartment({
        code: newDeptCode.trim(),
        name: newDeptName.trim(),
        nameFr: newDeptNameFr.trim() || newDeptName.trim(),
        nameEn: newDeptNameEn.trim() || newDeptName.trim(),
        description: newDeptDescription.trim(),
        managerUserId: newDeptManagerId || null,
        reason: newDeptReason.trim() || 'Department created via Admin Governance Console',
      });
      onBanner({ type: 'success', text: t('adminRbac.deptCreated', { name: newDeptName.trim() }) });
      setShowCreateDeptModal(false);
      setNewDeptCode('');
      setNewDeptName('');
      setNewDeptNameFr('');
      setNewDeptNameEn('');
      setNewDeptDescription('');
      setNewDeptManagerId('');
      setNewDeptReason('');
      await loadAllRbacData();
      if (res.department?.id) {
        await loadDepartmentMembers(res.department.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleEditDepartmentSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDept) return;
    setSaving(true);
    try {
      await api.adminUpdateDepartment(editingDept.id, {
        name: editDeptName.trim(),
        nameFr: editDeptNameFr.trim() || editDeptName.trim(),
        nameEn: editDeptNameEn.trim() || editDeptName.trim(),
        description: editDeptDescription.trim(),
        managerUserId: editDeptManagerId || null,
        isActive: editDeptActive,
        reason: editDeptReason.trim() || 'Department updated via Admin Governance Console',
      });
      onBanner({ type: 'success', text: t('adminRbac.deptUpdated') });
      setEditingDept(null);
      await loadAllRbacData();
      if (onRbacUpdated) await onRbacUpdated();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const filteredRoles = useMemo(() => {
    const q = roleSearch.trim().toLowerCase();
    if (!q) return roles;
    return roles.filter(
      (r) =>
        r.roleName.toLowerCase().includes(q) ||
        r.roleCode.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q)
    );
  }, [roles, roleSearch]);

  const selectedUserSummary = useMemo(
    () => users.find((u) => u.id === selectedUserId) || null,
    [users, selectedUserId]
  );

  const assignableRoleMap = useMemo(() => {
    const map = new Map<string, RbacDelegationOptions['assignableRoles'][number]>();
    for (const opt of delegationOptions?.assignableRoles || []) {
      map.set(opt.id, opt);
    }
    return map;
  }, [delegationOptions]);

  const filteredUsers = useMemo(() => {
    return users.filter((u) => {
      if (userAccountTypeFilter !== 'ALL' && u.accountType !== userAccountTypeFilter) return false;
      if (userStatusFilter !== 'ALL' && u.status.toUpperCase() !== userStatusFilter) return false;
      if (userDeptFilter === 'UNASSIGNED' && u.departmentId) return false;
      if (userDeptFilter !== 'ALL' && userDeptFilter !== 'UNASSIGNED' && u.departmentId !== userDeptFilter) {
        return false;
      }
      return true;
    });
  }, [users, userAccountTypeFilter, userStatusFilter, userDeptFilter]);

  const moduleNames = useMemo(() => Object.keys(groupedPermissions).sort(), [groupedPermissions]);

  const matrixModulesToRender = useMemo(() => {
    const q = matrixSearch.trim().toLowerCase();
    return moduleNames
      .filter((mod) => matrixModuleFilter === 'ALL' || mod === matrixModuleFilter)
      .map((mod) => {
        const items = (groupedPermissions[mod] || []).filter(
          (p) =>
            !q ||
            p.code.toLowerCase().includes(q) ||
            p.name.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q)
        );
        return { module: mod, items };
      })
      .filter((g) => g.items.length > 0);
  }, [moduleNames, groupedPermissions, matrixModuleFilter, matrixSearch]);

  // Showcase comparison roles in the Matrix header columns alongside the selected role
  const comparisonRoles = useMemo(() => {
    const preferredIds = [
      'ROLE_SUPER_ADMIN',
      'ROLE_FINANCE_ADMIN',
      'ROLE_FINANCE_OFFICER',
      'ROLE_OPERATIONS_OFFICER',
      'ROLE_CUSTOMER_SUPPORT',
    ];
    const picked = preferredIds
      .map((id) => roles.find((r) => r.id === id))
      .filter((r): r is RbacRole => Boolean(r));
    if (selectedMatrixRole && !picked.some((r) => r.id === selectedMatrixRole.id)) {
      picked.push(selectedMatrixRole);
    }
    return picked;
  }, [roles, selectedMatrixRole]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            {lockToUserManagement ? (
              <Users className="w-5 h-5 text-amber-400" />
            ) : (
              <ShieldCheck className="w-5 h-5 text-amber-400" />
            )}
            <h2 className="text-lg font-bold text-white font-display">
              {lockToUserManagement ? t('adminRbac.userMgmtTitle') : t('adminRbac.title')}
            </h2>
          </div>
          <p className="text-xs text-slate-400">
            {lockToUserManagement ? t('adminRbac.userMgmtSubtitle') : t('adminRbac.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!lockToUserManagement && canManageRoles && (
            <button
              type="button"
              onClick={() => setShowCreateRoleModal(true)}
              className="px-3.5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-sm flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('adminRbac.createRole')}</span>
            </button>
          )}
          {canCreateUsers && (
            <button
              type="button"
              onClick={openCreateAccountModal}
              className="px-3.5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-sm flex items-center gap-1.5"
              title={t('adminRbac.createStaffBtnTitle')}
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>{t('adminRbac.createUserBtn')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={loadAllRbacData}
            disabled={loading}
            className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl border border-slate-700 transition-colors"
            title={t('adminRbac.refreshRbacTitle')}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-tabs (hidden when locked to dedicated User Management module) */}
      {!lockToUserManagement && (
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2 text-xs">
          {canViewRolesOrMatrix && (
            <>
              <button
                type="button"
                onClick={() => setSubTab('ROLES')}
                className={`px-4 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors ${
                  subTab === 'ROLES'
                    ? 'bg-slate-800 text-amber-300 border border-amber-500/30'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{t('adminRbac.subtabRoles')} ({roles.length})</span>
              </button>

              <button
                type="button"
                onClick={() => setSubTab('MATRIX')}
                className={`px-4 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors ${
                  subTab === 'MATRIX'
                    ? 'bg-slate-800 text-amber-300 border border-amber-500/30'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{t('adminRbac.subtabMatrix')} ({permissions.length})</span>
              </button>
            </>
          )}

          {canViewUsers && (
            <button
              type="button"
              onClick={() => setSubTab('USERS')}
              className={`px-4 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors ${
                subTab === 'USERS'
                  ? 'bg-slate-800 text-amber-300 border border-amber-500/30'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>{t('adminRbac.subtabUsers')}</span>
            </button>
          )}

          {canViewDepartments && (
            <button
              type="button"
              onClick={() => setSubTab('DEPARTMENTS')}
              className={`px-4 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors ${
                subTab === 'DEPARTMENTS'
                  ? 'bg-slate-800 text-amber-300 border border-amber-500/30'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Network className="w-3.5 h-3.5" />
              <span>{t('adminRbac.subtabDepartments')} ({departments.length})</span>
            </button>
          )}

          {canViewAudit && (
            <button
              type="button"
              onClick={() => setSubTab('AUDIT')}
              className={`px-4 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors ${
                subTab === 'AUDIT'
                  ? 'bg-slate-800 text-amber-300 border border-amber-500/30'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>{t('adminRbac.subtabAudit')}</span>
            </button>
          )}
        </div>
      )}

      {/* SUBTAB 1: ROLES REGISTRY */}
      {subTab === 'ROLES' && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={roleSearch}
                onChange={(e) => setRoleSearch(e.target.value)}
                placeholder={t('adminRbac.roleSearchPlaceholder')}
                className="w-full pl-9 pr-3 py-2 bg-[#101827] border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-500/50"
              />
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              {t('adminRbac.rolesStatsLine', {
                active: roles.filter((r) => r.isActive).length,
                system: roles.filter((r) => r.isSystemRole).length,
                custom: roles.filter((r) => !r.isSystemRole).length,
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {filteredRoles.map((role) => {
              const isProtectedSuper = role.id === 'ROLE_SUPER_ADMIN';
              const canToggleThis = canManageRoles && !isProtectedSuper;

              return (
                <div
                  key={role.id}
                  className={`p-5 rounded-2xl border space-y-3 transition-colors ${
                    role.isActive
                      ? 'bg-[#101827] border-slate-800'
                      : 'bg-slate-900/50 border-slate-800/60 opacity-75'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold text-white font-display">{role.roleName}</h3>
                        <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-amber-300">
                          {role.id}
                        </span>
                        {role.isSystemRole && (
                          <span className="px-2 py-0.5 rounded bg-sky-950/70 border border-sky-800/70 text-[10px] font-semibold text-sky-300">
                            {t('adminRbac.systemBadge')}
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                            role.isActive
                              ? 'bg-emerald-950/70 border-emerald-800 text-emerald-300'
                              : 'bg-red-950/70 border-red-800 text-red-300'
                          }`}
                        >
                          {tStatus(role.isActive ? 'ACTIVE' : 'INACTIVE')}
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        {role.description || t('adminRbac.noDesc')}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
                    <div className="font-mono text-slate-400">
                      {t('adminRbac.permsUsersLine', {
                        perms: role.permissionCodes.length,
                        users: role.activeUserCount,
                      })}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          handleSelectMatrixRole(role);
                          setSubTab('MATRIX');
                        }}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold border border-slate-700"
                      >
                        {t('adminRbac.matrixBtn')}
                      </button>
                      {canManageRoles && (!isProtectedSuper || isSuperAdmin) && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingRole(role);
                            setEditRoleName(role.roleName);
                            setEditRoleDesc(role.description);
                            setEditRoleReason('');
                          }}
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold border border-slate-700 flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          <span>{t('common.edit')}</span>
                        </button>
                      )}
                      {canToggleThis && (
                        <button
                          type="button"
                          onClick={() => {
                            setToggleStatusModal({ role, nextActive: !role.isActive });
                            setToggleStatusReason('');
                          }}
                          className={`px-2.5 py-1 rounded-lg font-semibold border flex items-center gap-1 ${
                            role.isActive
                              ? 'bg-red-950/40 hover:bg-red-950/80 text-red-300 border-red-900/70'
                              : 'bg-emerald-950/40 hover:bg-emerald-950/80 text-emerald-300 border-emerald-900/70'
                          }`}
                        >
                          <Power className="w-3 h-3" />
                          <span>{role.isActive ? t('adminRbac.deactivateBtn') : t('adminRbac.activateBtn')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SUBTAB 2: PERMISSION MATRIX */}
      {subTab === 'MATRIX' && (
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label className="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  {t('adminRbac.editTargetRoleLabel')}
                </label>
                <select
                  value={selectedMatrixRoleId}
                  onChange={(e) => {
                    const found = roles.find((r) => r.id === e.target.value);
                    if (found) handleSelectMatrixRole(found);
                  }}
                  className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-amber-300 font-semibold"
                >
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.roleName} ({r.id}){!r.isActive ? ` [${tStatus('INACTIVE')}]` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  {t('adminRbac.moduleFilterLabel')}
                </label>
                <select
                  value={matrixModuleFilter}
                  onChange={(e) => setMatrixModuleFilter(e.target.value)}
                  className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200"
                >
                  <option value="ALL">{t('adminRbac.allModulesOpt', { count: permissions.length })}</option>
                  {moduleNames.map((m) => (
                    <option key={m} value={m}>
                      {m} ({(groupedPermissions[m] || []).length})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  {t('adminRbac.searchPermLabel')}
                </label>
                <input
                  type="text"
                  value={matrixSearch}
                  onChange={(e) => setMatrixSearch(e.target.value)}
                  placeholder={t('adminRbac.searchPermPlaceholder')}
                  className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                />
              </div>
            </div>

            {canEditMatrix && selectedMatrixRole && (
              <div className="flex items-center gap-2 shrink-0">
                {matrixHasChanges && (
                  <button
                    type="button"
                    onClick={() => handleSelectMatrixRole(selectedMatrixRole)}
                    className="px-3 py-2 text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-xl border border-slate-700"
                  >
                    {t('adminRbac.resetDraftBtn')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={!matrixHasChanges || saving}
                  onClick={() => setMatrixConfirmOpen(true)}
                  className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-sm disabled:opacity-40"
                >
                  {t('adminRbac.saveMatrix')} ({matrixDraftCodes.length})
                </button>
              </div>
            )}
          </div>

          <div className="rounded-2xl bg-[#101827] border border-slate-800 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-900/80 text-slate-300 text-[11px]">
                    <th className="py-3 px-4 min-w-[260px]">{t('adminRbac.permHeader')}</th>
                    {selectedMatrixRole && (
                      <th className="py-3 px-3 text-center bg-amber-500/10 border-x border-amber-500/20 text-amber-300 min-w-[130px]">
                        <div>{selectedMatrixRole.roleName}</div>
                        <div className="text-[9px] font-mono text-amber-400/80">
                          {t('adminRbac.editTargetRoleLabel')}
                        </div>
                      </th>
                    )}
                    {comparisonRoles
                      .filter((cr) => cr.id !== selectedMatrixRole?.id)
                      .map((cr) => (
                        <th key={cr.id} className="py-3 px-3 text-center min-w-[110px]">
                          <div>{cr.roleName}</div>
                          <div className="text-[9px] font-mono text-slate-500">{cr.roleCode}</div>
                        </th>
                      ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {matrixModulesToRender.map(({ module, items }) => (
                    <React.Fragment key={module}>
                      <tr className="bg-slate-900/50">
                        <td
                          colSpan={1 + (selectedMatrixRole ? 1 : 0) + comparisonRoles.filter((cr) => cr.id !== selectedMatrixRole?.id).length}
                          className="py-2 px-4 text-[10px] font-mono font-bold uppercase tracking-wider text-amber-400"
                        >
                          {t('adminRbac.modulePrefix', { module })}
                        </td>
                      </tr>
                      {items.map((perm) => {
                        const checkedInDraft = matrixDraftCodes.includes(perm.code);
                        const lockedByDelegation = !isSuperAdmin && !permissionSet.has(perm.code);
                        const lockedCriticalSuper =
                          selectedMatrixRole?.id === 'ROLE_SUPER_ADMIN' &&
                          ['roles.view', 'roles.manage', 'permissions.view', 'permissions.manage'].includes(perm.code);
                        const isEditable =
                          canEditMatrix &&
                          Boolean(selectedMatrixRole) &&
                          (selectedMatrixRole?.id !== 'ROLE_SUPER_ADMIN' || isSuperAdmin) &&
                          !lockedByDelegation &&
                          !lockedCriticalSuper;

                        return (
                          <tr key={perm.id} className="hover:bg-slate-900/35">
                            <td className="py-2.5 px-4">
                              <div className="font-semibold text-white">{perm.name}</div>
                              <div className="text-[11px] font-mono text-slate-400">{perm.code}</div>
                              {perm.description && (
                                <div className="text-[10px] text-slate-500 mt-0.5">{perm.description}</div>
                              )}
                            </td>

                            {selectedMatrixRole && (
                              <td className="py-2.5 px-3 text-center bg-amber-500/5 border-x border-amber-500/15">
                                {isEditable ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleDraftPermission(perm.code)}
                                    aria-label={perm.code}
                                    className={`inline-flex items-center justify-center w-7 h-7 rounded-lg border transition-colors ${
                                      checkedInDraft
                                        ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                                        : 'bg-slate-900 border-slate-700 text-slate-500 hover:border-slate-500'
                                    }`}
                                  >
                                    {checkedInDraft ? <Check className="w-4 h-4" /> : <X className="w-3.5 h-3.5" />}
                                  </button>
                                ) : (
                                  <span
                                    title={lockedByDelegation ? t('adminRbac.noPermissionDelegate') : t('adminRbac.protectedTooltip')}
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${
                                      checkedInDraft
                                        ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-800/70'
                                        : 'bg-slate-900 text-slate-500 border border-slate-800'
                                    }`}
                                  >
                                    <Lock className="w-2.5 h-2.5" />
                                    <span>{checkedInDraft ? t('adminRbac.yes') : t('adminRbac.no')}</span>
                                  </span>
                                )}
                              </td>
                            )}

                            {comparisonRoles
                              .filter((cr) => cr.id !== selectedMatrixRole?.id)
                              .map((cr) => {
                                const has = cr.permissionCodes.includes(perm.code);
                                return (
                                  <td key={cr.id} className="py-2.5 px-3 text-center">
                                    <span
                                      className={`inline-block px-2 py-0.5 rounded text-[10px] font-semibold ${
                                        has
                                          ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/60'
                                          : 'bg-slate-900/70 text-slate-500'
                                      }`}
                                    >
                                      {has ? t('adminRbac.yes') : t('adminRbac.no')}
                                    </span>
                                  </td>
                                );
                              })}
                          </tr>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 3: USER DIRECTORY, ROLE ASSIGNMENTS, PROFILE, STATUS & ACCOUNT HISTORY */}
      {subTab === 'USERS' && canViewUsers && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 space-y-3">
            <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder={t('adminRbac.searchUserPlaceholder')}
                  className="w-full pl-9 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <select
                  value={userAccountTypeFilter}
                  onChange={(e) => setUserAccountTypeFilter(e.target.value as 'ALL' | AccountType)}
                  className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
                >
                  <option value="ALL">{t('adminRbac.filterAccountTypeAll')}</option>
                  <option value="MEMBER">{t('adminRbac.accountType.MEMBER')}</option>
                  <option value="STAFF">{t('adminRbac.accountType.STAFF')}</option>
                  <option value="CLIENT">{t('adminRbac.accountType.CLIENT')}</option>
                  <option value="ADMINISTRATOR">{t('adminRbac.accountType.ADMINISTRATOR')}</option>
                </select>
                <select
                  value={userStatusFilter}
                  onChange={(e) =>
                    setUserStatusFilter(e.target.value as 'ALL' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED')
                  }
                  className="px-2.5 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
                >
                  <option value="ALL">{t('adminRbac.filterStatusAll')}</option>
                  <option value="ACTIVE">{tStatus('ACTIVE')}</option>
                  <option value="SUSPENDED">{tStatus('SUSPENDED')}</option>
                  <option value="DEACTIVATED">{tStatus('DEACTIVATED')}</option>
                </select>
              </div>

              {departments.length > 0 && (
                <select
                  value={userDeptFilter}
                  onChange={(e) => setUserDeptFilter(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-slate-200"
                >
                  <option value="ALL">{t('adminRbac.filterDeptAll')}</option>
                  <option value="UNASSIGNED">{t('adminRbac.filterDeptUnassigned')}</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {getDeptLabel(d)} ({d.code})
                    </option>
                  ))}
                </select>
              )}
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={staffOnly}
                  onChange={(e) => setStaffOnly(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900 text-amber-400"
                />
                <span>{t('adminRbac.staffOnlyToggle')}</span>
              </label>
            </div>

            <div className="rounded-2xl bg-[#101827] border border-slate-800 divide-y divide-slate-800/80 max-h-[680px] overflow-y-auto">
              {filteredUsers.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-400">{t('adminRbac.noMatchingUsers')}</div>
              ) : (
                filteredUsers.map((u) => {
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
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-[9px] font-mono text-amber-300">
                            {t(`adminRbac.accountType.${u.accountType}`)}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${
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
                      <div className="text-[11px] font-mono text-slate-400 truncate">{u.email}</div>
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {u.departmentCode && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 border border-slate-700 text-sky-300 flex items-center gap-1">
                            <Network className="w-2.5 h-2.5" />
                            <span>{u.departmentCode}</span>
                          </span>
                        )}
                        {u.roles.map((r) => (
                          <span
                            key={r.roleId}
                            className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${
                              r.isActive
                                ? 'bg-slate-900 border-slate-700 text-amber-300'
                                : 'bg-slate-950 border-slate-800 text-slate-500 line-through'
                            }`}
                          >
                            {r.roleId.replace(/^ROLE_/, '')}
                          </span>
                        ))}
                        {u.overrides.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-purple-950/60 border border-purple-800/70 text-purple-300">
                            {u.overrides.length} ALLOW/DENY
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-7">
            {!userAccessDetail ? (
              <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400 space-y-2">
                <Users className="w-8 h-8 text-slate-600 mx-auto" />
                <p>{t('adminRbac.selectUserPrompt')}</p>
              </div>
            ) : (
              <div className="space-y-5">
                {/* User Summary, Profile & Account Lifecycle */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-bold text-white font-display">
                          {userAccessDetail.user.fullName}
                        </h3>
                        {selectedUserSummary && (
                          <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-amber-300">
                            {t(`adminRbac.accountType.${selectedUserSummary.accountType}`)}
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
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
                      <div className="text-xs font-mono text-slate-400">
                        {userAccessDetail.user.email} · {userAccessDetail.user.id}
                      </div>
                      {selectedUserSummary && (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400 pt-1">
                          {selectedUserSummary.phoneNumber && (
                            <span className="font-mono text-slate-300">{selectedUserSummary.phoneNumber}</span>
                          )}
                          <span>
                            {selectedUserSummary.city}
                            {selectedUserSummary.countryCode ? `, ${selectedUserSummary.countryCode}` : ''}
                          </span>
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3 text-slate-500" />
                            <span>
                              {t('adminRbac.lastLoginLabel')}:{' '}
                              {selectedUserSummary.lastLoginAt
                                ? formatDateTime(selectedUserSummary.lastLoginAt)
                                : t('adminRbac.neverLoggedIn')}
                            </span>
                          </span>
                        </div>
                      )}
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

                  {/* Account Actions: Edit Profile + Lifecycle Status */}
                  {selectedUserSummary && (
                    <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-800/80">
                      {canUpdateUsers && (
                        <button
                          type="button"
                          onClick={() => openEditUserProfileModal(selectedUserSummary)}
                          className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-xs font-semibold flex items-center gap-1.5"
                        >
                          <UserCog className="w-3.5 h-3.5" />
                          <span>{t('adminRbac.editProfileBtn')}</span>
                        </button>
                      )}
                      {canSuspendUsers && userAccessDetail.user.id !== currentUser.id && (
                        <>
                          {userAccessDetail.user.status !== 'ACTIVE' && (
                            <button
                              type="button"
                              onClick={() => {
                                setStatusChangeModal({
                                  userId: userAccessDetail.user.id,
                                  fullName: userAccessDetail.user.fullName,
                                  currentStatus: userAccessDetail.user.status,
                                  nextStatus: 'ACTIVE',
                                });
                                setStatusChangeReason('');
                              }}
                              className="px-3 py-1.5 rounded-xl bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-300 border border-emerald-800/70 text-xs font-semibold flex items-center gap-1.5"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>{t('adminRbac.statusChangeBtn.ACTIVE')}</span>
                            </button>
                          )}
                          {userAccessDetail.user.status !== 'SUSPENDED' && (
                            <button
                              type="button"
                              onClick={() => {
                                setStatusChangeModal({
                                  userId: userAccessDetail.user.id,
                                  fullName: userAccessDetail.user.fullName,
                                  currentStatus: userAccessDetail.user.status,
                                  nextStatus: 'SUSPENDED',
                                });
                                setStatusChangeReason('');
                              }}
                              className="px-3 py-1.5 rounded-xl bg-amber-950/60 hover:bg-amber-900/70 text-amber-300 border border-amber-800/70 text-xs font-semibold flex items-center gap-1.5"
                            >
                              <PauseCircle className="w-3.5 h-3.5" />
                              <span>{t('adminRbac.statusChangeBtn.SUSPENDED')}</span>
                            </button>
                          )}
                          {userAccessDetail.user.status !== 'DEACTIVATED' && (
                            <button
                              type="button"
                              onClick={() => {
                                setStatusChangeModal({
                                  userId: userAccessDetail.user.id,
                                  fullName: userAccessDetail.user.fullName,
                                  currentStatus: userAccessDetail.user.status,
                                  nextStatus: 'DEACTIVATED',
                                });
                                setStatusChangeReason('');
                              }}
                              className="px-3 py-1.5 rounded-xl bg-red-950/60 hover:bg-red-900/70 text-red-300 border border-red-800/70 text-xs font-semibold flex items-center gap-1.5"
                            >
                              <Ban className="w-3.5 h-3.5" />
                              <span>{t('adminRbac.statusChangeBtn.DEACTIVATED')}</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {canAssignDepartments &&
                    (!selectedUserSummary ||
                      selectedUserSummary.accountType === 'STAFF' ||
                      selectedUserSummary.accountType === 'ADMINISTRATOR') && (
                      <form
                        onSubmit={(e) =>
                          handleAssignUserDepartment(
                            e,
                            userAccessDetail.user.id,
                            assignDeptId || null,
                            assignSupervisorId || null,
                            assignDeptReason
                          )
                        }
                        className="pt-3 border-t border-slate-800 space-y-2.5"
                      >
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
                            {users
                              .filter((u) => u.id !== userAccessDetail.user.id && u.status === 'ACTIVE')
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
                            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/40 text-xs font-bold whitespace-nowrap"
                          >
                            {t('common.save')}
                          </button>
                        </div>
                      </form>
                    )}
                </div>

                {/* Assigned Roles (Delegation-Aware) */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                  <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.assignedRolesHeading')}</h4>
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
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-white">{ur.roleName}</span>
                              <span className="font-mono text-[10px] text-amber-300">{ur.roleId}</span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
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
                              className="px-3 py-1 rounded-lg bg-red-950/50 hover:bg-red-950 text-red-300 border border-red-900/70 text-[11px] font-semibold shrink-0"
                            >
                              {t('adminRbac.revokeBtn')}
                            </button>
                          ) : canAssignAnyRole && ur.isActive && delOpt && !delOpt.canAssign ? (
                            <span
                              title={delOpt.blockReason || t('adminRbac.delegationLockedHint')}
                              className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-slate-500 text-[10px] flex items-center gap-1 shrink-0"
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
                    <form onSubmit={handleAssignRoleToUser} className="pt-3 border-t border-slate-800 space-y-3">
                      <div className="text-xs font-semibold text-amber-300">{t('adminRbac.assignRole')}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <select
                          value={assignRoleId}
                          onChange={(e) => setAssignRoleId(e.target.value)}
                          className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                        >
                          {(delegationOptions?.assignableRoles || []).length > 0
                            ? (delegationOptions?.assignableRoles || []).map((opt) => (
                                <option key={opt.id} value={opt.id} disabled={!opt.canAssign}>
                                  {opt.roleName} ({opt.id})
                                  {!opt.canAssign ? ` [${t('adminRbac.noPermissionDelegate')}]` : ''}
                                </option>
                              ))
                            : roles
                                .filter((r) => r.isActive && (r.id !== 'ROLE_SUPER_ADMIN' || isSuperAdmin))
                                .map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.roleName} ({r.id})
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
                          className="px-4 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 text-xs font-bold whitespace-nowrap disabled:opacity-40"
                        >
                          {t('adminRbac.assignRole')}
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {/* Individual Permission Overrides */}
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
                                className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono ${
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

                          {canManageOverridesEffective && ov.isActive && (
                            <button
                              type="button"
                              onClick={() => {
                                setRevokeOverrideModal({ permissionCode: ov.permissionCode });
                                setRevokeOverrideReason('');
                              }}
                              className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-300 hover:text-red-300 border border-slate-700 text-[11px] font-semibold shrink-0"
                            >
                              {t('adminRbac.revokeBtn')}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {canManageOverridesEffective && (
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
                        className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/30 text-xs font-bold"
                      >
                        {t('adminRbac.setOverride')}
                      </button>
                    </form>
                  )}
                </div>

                {/* Resolved Effective Permissions */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.effectivePerms')}</h4>
                    <span className="text-xs font-mono text-amber-300">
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

                {/* Account & Department History Timeline */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <History className="w-4 h-4 text-amber-400" />
                      <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.userHistoryTitle')}</h4>
                    </div>
                    <span className="text-[11px] font-mono text-slate-400">{userHistory.length}</span>
                  </div>
                  {userHistoryLoading ? (
                    <div className="text-xs text-slate-400 py-3">{t('common.loading')}</div>
                  ) : userHistory.length === 0 ? (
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
                                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold border ${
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
                            <span className="text-[10px] font-mono text-slate-400">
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
      )}

      {/* SUBTAB 4: DEPARTMENTAL ORGANIZATION & STAFFING */}
      {subTab === 'DEPARTMENTS' && canViewDepartments && (
        <div className="space-y-6">
          <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <Network className="w-4 h-4 text-amber-400" />
                <h3 className="text-sm font-bold text-white font-display">{t('adminRbac.deptTitle')}</h3>
              </div>
              <p className="text-xs text-slate-400 mt-1">{t('adminRbac.deptSubtitle')}</p>
            </div>
            {canManageDepartments && (
              <button
                type="button"
                onClick={() => setShowCreateDeptModal(true)}
                className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl flex items-center gap-1.5 shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('adminRbac.createDept')}</span>
              </button>
            )}
          </div>

          <div className="px-4 py-3 rounded-xl bg-amber-950/30 border border-amber-800/60 flex items-center gap-2.5 text-xs text-amber-200">
            <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{t('adminRbac.sodIsolationNotice')}</span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-6 space-y-3">
              {departments.map((dept) => {
                const isSelected = selectedDeptId === dept.id;
                return (
                  <div
                    key={dept.id}
                    className={`p-4 rounded-2xl border space-y-2.5 transition-colors ${
                      isSelected
                        ? 'bg-amber-500/10 border-amber-500/40'
                        : dept.isActive
                        ? 'bg-[#101827] border-slate-800'
                        : 'bg-slate-900/50 border-slate-800/60 opacity-75'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-sm font-bold text-white font-display">{getDeptLabel(dept)}</h4>
                          <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-amber-300">
                            {dept.code}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              dept.isActive
                                ? 'bg-emerald-950/70 border-emerald-800 text-emerald-300'
                                : 'bg-red-950/70 border-red-800 text-red-300'
                            }`}
                          >
                            {tStatus(dept.isActive ? 'ACTIVE' : 'INACTIVE')}
                          </span>
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed">
                          {language === 'en'
                            ? dept.descriptionEn || dept.description
                            : dept.descriptionFr || dept.description}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px]">
                      <div className="text-slate-400">
                        <span className="font-mono text-white font-bold">{dept.memberCount}</span> {t('adminRbac.deptMembers').toLowerCase()} ·{' '}
                        {t('adminRbac.deptManager')}:{' '}
                        <strong className="text-slate-200">{dept.managerName || t('adminRbac.noManager')}</strong>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => loadDepartmentMembers(dept.id)}
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold border border-slate-700"
                        >
                          {t('adminRbac.viewRoster')}
                        </button>
                        {canManageDepartments && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingDept(dept);
                              setEditDeptName(dept.name);
                              setEditDeptNameFr(dept.nameFr || dept.name);
                              setEditDeptNameEn(dept.nameEn || dept.name);
                              setEditDeptDescription(dept.description || '');
                              setEditDeptManagerId(dept.managerUserId || '');
                              setEditDeptActive(dept.isActive);
                              setEditDeptReason('');
                            }}
                            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold border border-slate-700 flex items-center gap-1"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>{t('common.edit')}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="lg:col-span-6 space-y-4">
              {!deptMembersData ? (
                <div className="p-8 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400 space-y-2">
                  <Building2 className="w-7 h-7 text-slate-600 mx-auto" />
                  <p>{t('adminRbac.selectDept')}</p>
                </div>
              ) : (
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div>
                      <div className="text-[10px] font-mono text-amber-400">{deptMembersData.department.code}</div>
                      <h4 className="text-sm font-bold text-white font-display">
                        {getDeptLabel(deptMembersData.department)} — {t('adminRbac.deptMembers')}
                      </h4>
                    </div>
                    <span className="text-xs font-mono text-slate-400">
                      {deptMembersData.members.length}
                    </span>
                  </div>

                  {deptMembersData.members.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400">{t('adminRbac.noDept')}</div>
                  ) : (
                    <div className="space-y-2 max-h-72 overflow-y-auto">
                      {deptMembersData.members.map((m) => (
                        <div
                          key={m.id}
                          className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-white truncate">{m.fullName}</span>
                              {m.isManager && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[9px] font-bold">
                                  {t('adminRbac.managerBadge')}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-slate-400 truncate">{m.email}</div>
                            {m.supervisorEmail && (
                              <div className="text-[10px] text-slate-500">
                                {t('adminRbac.supervisor')}: {m.supervisorEmail}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1 justify-end">
                            {m.roles.map((r) => (
                              <span
                                key={r.roleId}
                                className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 font-mono text-[10px] text-amber-300"
                              >
                                {r.roleId.replace(/^ROLE_/, '')}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {canAssignDepartments && deptMembersData.department.isActive && (
                    <form
                      onSubmit={(e) =>
                        handleAssignUserDepartment(
                          e,
                          rosterAssignUserId,
                          deptMembersData.department.id,
                          rosterAssignSupervisorId || null,
                          rosterAssignReason
                        )
                      }
                      className="pt-3 border-t border-slate-800 space-y-2.5"
                    >
                      <div className="text-xs font-semibold text-amber-300">{t('adminRbac.assignDept')}</div>
                      <select
                        value={rosterAssignUserId}
                        onChange={(e) => setRosterAssignUserId(e.target.value)}
                        required
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                      >
                        <option value="">— {t('adminRbac.subtabUsers')} —</option>
                        {users
                          .filter((u) => u.status === 'ACTIVE')
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.fullName} ({u.email})
                            </option>
                          ))}
                      </select>
                      <select
                        value={rosterAssignSupervisorId}
                        onChange={(e) => setRosterAssignSupervisorId(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200"
                      >
                        <option value="">{t('adminRbac.supervisor')} ({t('common.optional')})</option>
                        {users
                          .filter((u) => u.id !== rosterAssignUserId && u.status === 'ACTIVE')
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.fullName} ({u.email})
                            </option>
                          ))}
                      </select>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={rosterAssignReason}
                          onChange={(e) => setRosterAssignReason(e.target.value)}
                          placeholder={t('adminRbac.reasonRequired')}
                          required
                          minLength={3}
                          className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
                        />
                        <button
                          type="submit"
                          disabled={saving || !rosterAssignUserId}
                          className="px-4 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 text-xs font-bold whitespace-nowrap"
                        >
                          {t('common.confirm')}
                        </button>
                      </div>
                    </form>
                  )}
                  {!deptMembersData.department.isActive && (
                    <div className="p-3 rounded-xl bg-red-950/30 border border-red-900/60 text-xs text-red-300">
                      {t('adminRbac.deptInactiveNote')}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Department Assignment History Panel */}
          <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <History className="w-4 h-4 text-amber-400" />
                  <h4 className="text-sm font-bold text-white font-display">{t('adminRbac.historyTitle')}</h4>
                </div>
                <p className="text-xs text-slate-400 mt-0.5">{t('adminRbac.historySubtitle')}</p>
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setHistoryScope('SELECTED')}
                  className={`px-3 py-1.5 rounded-lg font-semibold border transition-colors ${
                    historyScope === 'SELECTED'
                      ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                  }`}
                >
                  {t('adminRbac.historyFilterSelected')}
                </button>
                <button
                  type="button"
                  onClick={() => setHistoryScope('ALL')}
                  className={`px-3 py-1.5 rounded-lg font-semibold border transition-colors ${
                    historyScope === 'ALL'
                      ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                  }`}
                >
                  {t('adminRbac.historyFilterAll')}
                </button>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                    <th className="py-2 pr-3">{t('adminRbac.historyColWhen')}</th>
                    <th className="py-2 pr-3">{t('adminRbac.historyColStaff')}</th>
                    <th className="py-2 pr-3">{t('adminRbac.historyColTransition')}</th>
                    <th className="py-2 pr-3">{t('adminRbac.historyColSupervisor')}</th>
                    <th className="py-2 pr-3">{t('adminRbac.historyColBy')}</th>
                    <th className="py-2">{t('adminRbac.historyColReason')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 text-[11px]">
                  {departmentHistory.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-400">
                        {t('adminRbac.historyEmpty')}
                      </td>
                    </tr>
                  ) : (
                    departmentHistory.map((h) => {
                      const prevLabel = h.previousDepartmentCode || t('adminRbac.historyUnassigned');
                      const nextLabel = h.newDepartmentCode || t('adminRbac.historyUnassigned');
                      return (
                        <tr key={h.id} className="hover:bg-slate-900/40">
                          <td className="py-2 pr-3 text-slate-400 whitespace-nowrap font-mono">
                            {formatDateTime(h.createdAt)}
                          </td>
                          <td className="py-2 pr-3">
                            <div className="font-semibold text-white">{h.userName || h.userId}</div>
                            <div className="text-[10px] font-mono text-slate-400">{h.userEmail}</div>
                          </td>
                          <td className="py-2 pr-3 font-mono">
                            <span className="text-slate-400">{prevLabel}</span>
                            <span className="mx-1.5 text-amber-400">→</span>
                            <span className="text-emerald-300 font-bold">{nextLabel}</span>
                          </td>
                          <td className="py-2 pr-3 font-mono text-slate-300">
                            {h.newSupervisorEmail || h.newSupervisorUserId || t('common.na')}
                          </td>
                          <td className="py-2 pr-3 font-mono text-amber-300">
                            {h.assignedByEmail || h.assignedBy}
                          </td>
                          <td className="py-2 text-slate-300 max-w-xs truncate">{h.reason || '—'}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUBTAB 5: RBAC AUDIT HISTORY */}
      {subTab === 'AUDIT' && canViewAudit && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display">{t('adminRbac.subtabAudit')}</h3>
              <p className="text-xs text-slate-400">{t('adminRbac.auditSubtitle')}</p>
            </div>
            <select
              value={auditModuleFilter}
              onChange={(e) => setAuditModuleFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white"
            >
              <option value="">{t('adminRbac.allModulesAuditOpt')}</option>
              <option value="roles">roles</option>
              <option value="permissions">permissions</option>
              <option value="users">users</option>
              <option value="departments">{t('adminRbac.auditDeptOpt')}</option>
              <option value="rbac_enforcement">rbac_enforcement</option>
            </select>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2.5 pr-3">{t('adminRbac.colTimestamp')}</th>
                  <th className="py-2.5 pr-3">{t('adminRbac.colActor')}</th>
                  <th className="py-2.5 pr-3">{t('adminRbac.colAction')}</th>
                  <th className="py-2.5 pr-3">{t('adminRbac.colTarget')}</th>
                  <th className="py-2.5">{t('adminRbac.colReasonDiff')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-[11px]">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-400 font-sans">
                      {t('adminRbac.noAuditEvents')}
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-900/40">
                      <td className="py-2.5 pr-3 text-slate-400 whitespace-nowrap">
                        {formatDateTime(log.created_at)}
                      </td>
                      <td className="py-2.5 pr-3 text-amber-300">{log.actor_email || log.actor_user_id}</td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`px-2 py-0.5 rounded font-bold ${
                            log.action.includes('DENIED') || log.action.includes('REVOKED') || log.action.includes('DEACTIVATED')
                              ? 'bg-red-950/70 text-red-300'
                              : 'bg-slate-800 text-emerald-300'
                          }`}
                        >
                          {log.action}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">
                        {log.target_email || log.target_role_id || log.target_user_id || '—'}
                        {log.permission_code ? ` (${log.permission_code})` : ''}
                      </td>
                      <td className="py-2.5 text-slate-300 font-sans max-w-md">
                        <div className="truncate">{log.reason || '—'}</div>
                        {(log.new_value || log.new_value_json) && (
                          <div className="text-[10px] font-mono text-slate-500 truncate">
                            {log.new_value || log.new_value_json}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* MODAL: CREATE CUSTOM ROLE */}
      {showCreateRoleModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-2xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.createRole')}</h3>
              <button type="button" onClick={() => setShowCreateRoleModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <form onSubmit={handleCreateRole} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.roleCodeLabel')}</label>
                  <input
                    type="text"
                    value={newRoleCode}
                    onChange={(e) => setNewRoleCode(e.target.value)}
                    required
                    placeholder="REGIONAL_AUDITOR"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.displayNameLabel')}</label>
                  <input
                    type="text"
                    value={newRoleName}
                    onChange={(e) => setNewRoleName(e.target.value)}
                    required
                    placeholder="Regional Auditor"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.descLabel')}</label>
                <textarea
                  rows={2}
                  value={newRoleDescription}
                  onChange={(e) => setNewRoleDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">
                  {t('adminRbac.subtabMatrix')} {t('adminRbac.permsCountLabel', { count: newRolePermIds.length })}
                </label>
                <div className="max-h-48 overflow-y-auto p-3 rounded-xl bg-slate-900 border border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {permissions
                    .filter((p) => isSuperAdmin || permissionSet.has(p.code))
                    .map((p) => {
                      const checked = newRolePermIds.includes(p.id);
                      return (
                        <label key={p.id} className="flex items-center gap-2 text-[11px] text-slate-200 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setNewRolePermIds((prev) =>
                                prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                              )
                            }
                            className="rounded border-slate-600 bg-slate-950 text-amber-400"
                          />
                          <span className="font-mono text-amber-300">{p.code}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={newRoleReason}
                  onChange={(e) => setNewRoleReason(e.target.value)}
                  placeholder={t('adminRbac.permReasonPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateRoleModal(false)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl"
                >
                  {saving ? t('adminRbac.creating') : t('adminRbac.createRole')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT ROLE METADATA */}
      {editingRole && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.editRoleTitle', { code: editingRole.id })}
              </h3>
              <button type="button" onClick={() => setEditingRole(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <form onSubmit={handleEditRoleSave} className="space-y-3">
              {!editingRole.isSystemRole && (
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.displayNameLabel')}</label>
                  <input
                    type="text"
                    value={editRoleName}
                    onChange={(e) => setEditRoleName(e.target.value)}
                    required
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.descLabel')}</label>
                <textarea
                  rows={3}
                  value={editRoleDesc}
                  onChange={(e) => setEditRoleDesc(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={editRoleReason}
                  onChange={(e) => setEditRoleReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button type="button" onClick={() => setEditingRole(null)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl">
                  {t('adminRbac.saveChanges')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: TOGGLE ROLE STATUS */}
      {toggleStatusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">
                {toggleStatusModal.nextActive ? t('adminRbac.activateRoleTitle') : t('adminRbac.deactivateRoleTitle')}: {toggleStatusModal.role.roleName}
              </h3>
            </div>
            <p className="text-xs text-slate-300">
              {toggleStatusModal.nextActive
                ? t('adminRbac.activateRoleDesc', { name: toggleStatusModal.role.roleName, code: toggleStatusModal.role.id })
                : t('adminRbac.deactivateRoleDesc', { name: toggleStatusModal.role.roleName, code: toggleStatusModal.role.id })}
            </p>
            <form onSubmit={handleConfirmToggleStatus} className="space-y-3">
              <input
                type="text"
                value={toggleStatusReason}
                onChange={(e) => setToggleStatusReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setToggleStatusModal(null)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl">
                  {t('common.confirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM SAVE PERMISSION MATRIX */}
      {matrixConfirmOpen && selectedMatrixRole && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <ShieldAlert className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.saveMatrix')}: {selectedMatrixRole.roleName}
              </h3>
            </div>
            <p className="text-xs text-slate-300">
              {t('adminRbac.matrixSaveConfirmDesc', {
                name: selectedMatrixRole.roleName,
                code: selectedMatrixRole.id,
              })}{' '}
              (<strong className="text-white">{matrixDraftCodes.length}</strong>)
            </p>
            <form onSubmit={handleConfirmMatrixSave} className="space-y-3">
              <input
                type="text"
                value={matrixSaveReason}
                onChange={(e) => setMatrixSaveReason(e.target.value)}
                required
                minLength={3}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setMatrixConfirmOpen(false)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl">
                  {saving ? t('common.saving') : t('adminRbac.saveMatrix')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM REVOKE ROLE */}
      {revokeRoleModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white font-display">
              {t('adminRbac.revokeRoleTitle')}: {revokeRoleModal.roleName}
            </h3>
            <form onSubmit={handleConfirmRevokeRole} className="space-y-3">
              <input
                type="text"
                value={revokeRoleReason}
                onChange={(e) => setRevokeRoleReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRevokeRoleModal(null)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded-xl">
                  {t('common.confirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM REVOKE OVERRIDE */}
      {revokeOverrideModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white font-display">
              {t('adminRbac.revokeOverrideTitle')}: {revokeOverrideModal.permissionCode}
            </h3>
            <form onSubmit={handleConfirmRevokeOverride} className="space-y-3">
              <input
                type="text"
                value={revokeOverrideReason}
                onChange={(e) => setRevokeOverrideReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRevokeOverrideModal(null)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded-xl">
                  {t('common.confirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CREATE DEPARTMENT */}
      {showCreateDeptModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.createDept')}</h3>
              <button type="button" onClick={() => setShowCreateDeptModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <form onSubmit={handleCreateDepartment} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptCode')}</label>
                  <input
                    type="text"
                    required
                    value={newDeptCode}
                    onChange={(e) => setNewDeptCode(e.target.value)}
                    placeholder="INTERNAL_AUDIT"
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptName')}</label>
                  <input
                    type="text"
                    required
                    value={newDeptName}
                    onChange={(e) => setNewDeptName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptNameFr')}</label>
                  <input
                    type="text"
                    value={newDeptNameFr}
                    onChange={(e) => setNewDeptNameFr(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptNameEn')}</label>
                  <input
                    type="text"
                    value={newDeptNameEn}
                    onChange={(e) => setNewDeptNameEn(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.descLabel')}</label>
                <textarea
                  rows={2}
                  value={newDeptDescription}
                  onChange={(e) => setNewDeptDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptManager')}</label>
                <select
                  value={newDeptManagerId}
                  onChange={(e) => setNewDeptManagerId(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                >
                  <option value="">{t('adminRbac.noManager')}</option>
                  {users
                    .filter((u) => u.status === 'ACTIVE')
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.fullName} ({u.email})
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={newDeptReason}
                  onChange={(e) => setNewDeptReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button type="button" onClick={() => setShowCreateDeptModal(false)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl">
                  {saving ? t('adminRbac.creating') : t('adminRbac.createDept')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: EDIT DEPARTMENT */}
      {editingDept && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.editDept')} ({editingDept.code})
              </h3>
              <button type="button" onClick={() => setEditingDept(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <form onSubmit={handleEditDepartmentSave} className="space-y-3">
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptName')}</label>
                <input
                  type="text"
                  required
                  value={editDeptName}
                  onChange={(e) => setEditDeptName(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptNameFr')}</label>
                  <input
                    type="text"
                    value={editDeptNameFr}
                    onChange={(e) => setEditDeptNameFr(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptNameEn')}</label>
                  <input
                    type="text"
                    value={editDeptNameEn}
                    onChange={(e) => setEditDeptNameEn(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.descLabel')}</label>
                <textarea
                  rows={2}
                  value={editDeptDescription}
                  onChange={(e) => setEditDeptDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.deptManager')}</label>
                <select
                  value={editDeptManagerId}
                  onChange={(e) => setEditDeptManagerId(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                >
                  <option value="">{t('adminRbac.noManager')}</option>
                  {users
                    .filter((u) => u.status === 'ACTIVE')
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.fullName} ({u.email})
                      </option>
                    ))}
                </select>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editDeptActive}
                  onChange={(e) => setEditDeptActive(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950 text-amber-400"
                />
                <span>{tStatus('ACTIVE')}</span>
              </label>
              <div>
                <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.auditReasonLabel')}</label>
                <input
                  type="text"
                  value={editDeptReason}
                  onChange={(e) => setEditDeptReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button type="button" onClick={() => setEditingDept(null)} className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl">
                  {t('common.cancel')}
                </button>
                <button type="submit" disabled={saving} className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl">
                  {t('adminRbac.saveChanges')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CREATE ACCOUNT (MEMBER | STAFF | CLIENT | ADMINISTRATOR) */}
      {showCreateStaffModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-2xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('adminRbac.createUserBtn')}</h3>
              <button
                type="button"
                onClick={() => setShowCreateStaffModal(false)}
                className="text-slate-400 hover:text-white"
                aria-label={t('common.closeModal')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateStaffUser} className="space-y-4">
              {/* Account Type Selector (strictly filtered by delegation authority) */}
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
                        onClick={() => handleSelectCreateAccountType(acctType)}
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

              {/* Provisioning Mode: Password vs 48h Invite */}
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
                    value={staffFirstName}
                    onChange={(e) => setStaffFirstName(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.lastName')}</label>
                  <input
                    type="text"
                    required
                    value={staffLastName}
                    onChange={(e) => setStaffLastName(e.target.value)}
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
                    value={staffEmail}
                    onChange={(e) => setStaffEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.phoneLabel')}</label>
                  <input
                    type="text"
                    required
                    value={staffPhone}
                    onChange={(e) => setStaffPhone(e.target.value)}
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
                      value={staffPassword}
                      onChange={(e) => setStaffPassword(e.target.value)}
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
                    value={staffCountryCode}
                    onChange={(e) => setStaffCountryCode(e.target.value)}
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
                    value={staffCity}
                    onChange={(e) => setStaffCity(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.preferredLangLabel')}</label>
                  <select
                    value={staffPreferredLang}
                    onChange={(e) => setStaffPreferredLang(e.target.value as SupportedLanguage)}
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
                    value={staffInitialStatus}
                    onChange={(e) => setStaffInitialStatus(e.target.value as 'ACTIVE' | 'SUSPENDED')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="ACTIVE">{tStatus('ACTIVE')}</option>
                    <option value="SUSPENDED">{tStatus('SUSPENDED')}</option>
                  </select>
                </div>
              </div>

              {/* Client-specific details */}
              {createAccountType === 'CLIENT' && (
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientBusinessName')}</label>
                      <input
                        type="text"
                        required
                        value={clientBusinessName}
                        onChange={(e) => setClientBusinessName(e.target.value)}
                        placeholder="Kinshasa Insights SARL"
                        className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientTypeLabel')}</label>
                      <select
                        value={clientType}
                        onChange={(e) => setClientType(e.target.value as 'BUSINESS' | 'INDIVIDUAL')}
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
                      value={clientCountry}
                      onChange={(e) => setClientCountry(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.clientBusinessDesc')}</label>
                    <textarea
                      rows={2}
                      value={clientBusinessDesc}
                      onChange={(e) => setClientBusinessDesc(e.target.value)}
                      className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white"
                    />
                  </div>
                  {(isSuperAdmin || can('clients.manage')) && (
                    <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={clientVerifyNow}
                        onChange={(e) => setClientVerifyNow(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-950 text-amber-400"
                      />
                      <span>{t('adminRbac.clientVerifyNow')}</span>
                    </label>
                  )}
                </div>
              )}

              {/* Department & Roles for STAFF / ADMINISTRATOR */}
              {(createAccountType === 'STAFF' || createAccountType === 'ADMINISTRATOR') && (
                <>
                  {canAssignDepartments && departments.length > 0 && (
                    <div>
                      <label className="block text-xs text-slate-300 mb-1">{t('adminRbac.departmentOptional')}</label>
                      <select
                        value={staffDepartmentId}
                        onChange={(e) => setStaffDepartmentId(e.target.value)}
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
                                checked={staffRoleIds.includes(r.id)}
                                onChange={() =>
                                  setStaffRoleIds((prev) =>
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
                  value={staffReason}
                  onChange={(e) => setStaffReason(e.target.value)}
                  placeholder={t('adminRbac.reasonRequired')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateStaffModal(false)}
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
      {editingUserProfile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.editProfileTitle', { email: editingUserProfile.email })}
              </h3>
              <button
                type="button"
                onClick={() => setEditingUserProfile(null)}
                className="text-slate-400 hover:text-white"
                aria-label={t('common.closeModal')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveUserProfile} className="space-y-3">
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
                  value={editPhoneNumber}
                  onChange={(e) => setEditPhoneNumber(e.target.value)}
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
                  onClick={() => setEditingUserProfile(null)}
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

      {/* MODAL: USER ACCOUNT STATUS CHANGE */}
      {statusChangeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center gap-2 text-amber-300">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-white font-display">
                {t('adminRbac.statusModalTitle', { status: tStatus(statusChangeModal.nextStatus) })}
              </h3>
            </div>
            <p className="text-xs text-slate-300">
              {t('adminRbac.statusModalDesc', {
                name: statusChangeModal.fullName,
                status: tStatus(statusChangeModal.nextStatus),
              })}
            </p>
            <form onSubmit={handleConfirmUserStatusChange} className="space-y-3">
              <input
                type="text"
                required
                minLength={3}
                value={statusChangeReason}
                onChange={(e) => setStatusChangeReason(e.target.value)}
                placeholder={t('adminRbac.reasonRequired')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setStatusChangeModal(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className={`px-4 py-2 text-xs font-bold rounded-xl ${
                    statusChangeModal.nextStatus === 'ACTIVE'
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
    </div>
  );
};
