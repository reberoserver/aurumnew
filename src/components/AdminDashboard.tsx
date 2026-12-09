import React, { useState, useEffect, useMemo } from 'react';
import {
  User,
  PayoutBatch,
  AuditLog,
  FraudFlag,
  Dispute,
  TaskCategory,
  TaskSubmission,
  CompanyFundingAllocation,
  AdminModuleKey,
  StagingFixturesReport,
} from '../types.ts';
import { api } from '../api.ts';
import { AdminClientsTab } from './AdminClientsTab.tsx';
import { AdminClientTasksTab } from './AdminClientTasksTab.tsx';
import { AdminReferralsTab } from './AdminReferralsTab.tsx';
import { AdminWalletsTab } from './AdminWalletsTab.tsx';
import { AdminCompanyFundingTab } from './AdminCompanyFundingTab.tsx';
import { AdminDirectoryTab } from './AdminDirectoryTab.tsx';
import { AdminRolesPermissionsTab } from './AdminRolesPermissionsTab.tsx';
import { UserManagement } from './admin/UserManagement.tsx';
import { AdminAnalyticsSection } from './analytics/AdminAnalyticsSection.tsx';
import { dollarsToCents, isOperationalCurrency } from '../config/market.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { APP_VERSION, APP_RELEASE_DATE } from '../version.ts';
import { usePermissions } from '../hooks/usePermissions.ts';
import { PermissionGate, RequirePermission, UnauthorizedAccessView } from './rbac/PermissionGate.tsx';
import {
  ADMIN_SLUG_TO_ITEM,
  ADMIN_TAB_TO_SLUG,
  AdminSidebarItemConfig,
  SidebarCategoryId,
  SidebarIconName,
  canAccessAdminModule,
  filterSidebarCategoriesForUser,
  getFirstAuthorizedAdminTab,
  resolveAdminTabFromSlug,
} from './AdminSidebarConfig.ts';
import {
  ShieldCheck,
  FileCheck,
  Calendar,
  AlertOctagon,
  Users,
  Database,
  Play,
  Download,
  Eye,
  Plus,
  RefreshCw,
  FileText,
  ArrowUpRight,
  LayoutDashboard,
  Gift,
  Wallet,
  Building2,
  Briefcase,
  BookOpen,
  ChevronDown,
  ChevronRight,
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
  X,
  Lock,
  Network,
  Search,
} from 'lucide-react';

interface AdminDashboardProps {
  user: User;
  onRefresh: () => Promise<any> | void;
}

const SIDEBAR_ICON_MAP: Record<SidebarIconName, React.FC<{ className?: string }>> = {
  LayoutDashboard,
  Users,
  Gift,
  Wallet,
  Database,
  Calendar,
  FileCheck,
  Building2,
  Briefcase,
  BookOpen,
  AlertOctagon,
  FileText,
  ShieldCheck,
  Network,
  Play,
};

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ user, onRefresh }) => {
  const { t, language, locale, tStatus, formatMoney, formatDateTime } = useLanguage();
  const { can, canAny } = usePermissions(user);

  // Derived DB-driven capability flags (zero hardcoded role-label checks for authorization)
  const canLoadOverview = canAny(['dashboard.view', 'reports.view', 'finance.view', 'funding.view']);
  const canLoadReviews = canAny(['submissions.view', 'submissions.review']);
  const canGradeReviews = canAny(['submissions.review']);
  const canLoadPayouts = canAny(['payouts.view', 'payouts.prepare', 'payouts.approve', 'payouts.execute', 'finance.reconcile']);
  const canPreparePayouts = can('payouts.prepare');
  const canApprovePayouts = can('payouts.approve');
  const canExecutePayouts = can('payouts.execute');
  const canExportPayoutCsv = canAny(['reports.export', 'payouts.view', 'finance.view']);
  const canLoadMembers = canAny(['users.view', 'kyc.view', 'memberships.view']);
  const canVerifyKyc = can('kyc.review');
  const canSuspendMembers = can('users.suspend');
  const canLoadFraud = can('fraud.view');
  const canLoadDisputes = can('disputes.view');
  const canLoadAudit = can('audit_logs.view');
  const canLoadClientTasks = canAny(['client_tasks.view', 'client_tasks.approve']);
  const canLoadCompanyFunds = canAny(['funding.view', 'funding.manage', 'funding.verify', 'funding.approve']);
  const canCreateFundedTask = can('tasks.create');
  const canRunPlatformTests = can('system.tests_run');

  const visibleCategories = useMemo(() => filterSidebarCategoriesForUser(user), [user]);
  const firstAuthorizedTab = useMemo(() => getFirstAuthorizedAdminTab(user), [user]);

  // Sidebar & responsive states
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({});
  const [sidebarSearch, setSidebarSearch] = useState('');

  // Route & unauthorized direct URL tracking (#admin/<slug>)
  const [activeTab, setActiveTab] = useState<AdminModuleKey>(() => {
    const fromHash = typeof window !== 'undefined' ? resolveAdminTabFromSlug(window.location.hash) : null;
    if (fromHash) return fromHash;
    return firstAuthorizedTab || 'OVERVIEW';
  });
  const [unauthorizedTarget, setUnauthorizedTarget] = useState<AdminSidebarItemConfig | null>(null);

  const [pendingClientTasksCount, setPendingClientTasksCount] = useState(0);
  const [pendingCompanyFundsCount, setPendingCompanyFundsCount] = useState(0);
  const [activeCompanyFunds, setActiveCompanyFunds] = useState<CompanyFundingAllocation[]>([]);

  // Module data states
  const [overview, setOverview] = useState<any>(null);
  const [pendingReviews, setPendingReviews] = useState<TaskSubmission[]>([]);
  const [payoutBatches, setPayoutBatches] = useState<PayoutBatch[]>([]);
  const [payoutCurrency] = useState<'USD'>('USD');
  const [batchExtRefs, setBatchExtRefs] = useState<Record<string, string>>({});
  const [batchPayoutChannels, setBatchPayoutChannels] = useState<Record<string, string>>({});
  const [confirmExecuteBatchId, setConfirmExecuteBatchId] = useState<string | null>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [fraudFlags, setFraudFlags] = useState<FraudFlag[]>([]);
  const [disputes, setDisputes] = useState<Dispute[]>([]);
  const [categories, setCategories] = useState<TaskCategory[]>([]);
  const [testResults, setTestResults] = useState<any>(null);
  const [stagingFixtures, setStagingFixtures] = useState<StagingFixturesReport | null>(null);

  const [loading, setLoading] = useState(false);
  const [analyticsRefreshKey, setAnalyticsRefreshKey] = useState(0);
  const [actionLoading, setActionLoading] = useState(false);
  const [bannerMessage, setBannerMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Inspection modal
  const [inspectSubmission, setInspectSubmission] = useState<TaskSubmission | null>(null);
  const [reviewVerdict, setReviewVerdict] = useState<'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED'>('APPROVED');
  const [reviewFeedback, setReviewFeedback] = useState('');
  const [rejectionCode, setRejectionCode] = useState('POOR_EVIDENCE_QUALITY');

  // Create task modal
  const [showCreateTaskModal, setShowCreateTaskModal] = useState(false);
  const [newTaskFundingSourceId, setNewTaskFundingSourceId] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskCategory, setNewTaskCategory] = useState('');
  const [newTaskReward, setNewTaskReward] = useState(5);
  const [newTaskMaxSlots, setNewTaskMaxSlots] = useState(50);
  const [newTaskEstimatedMin, setNewTaskEstimatedMin] = useState(30);
  const [newTaskDeadlineHours, setNewTaskDeadlineHours] = useState(48);
  const [newTaskDescription, setNewTaskDescription] = useState('');
  const [newTaskInstructions, setNewTaskInstructions] = useState('');
  const [newTaskEvidence, setNewTaskEvidence] = useState('');

  // Sync route on hashchange / popstate / permission changes
  const syncFromLocation = () => {
    const rawHash = window.location.hash || '';
    const requested = resolveAdminTabFromSlug(rawHash);
    if (requested) {
      const slug = ADMIN_TAB_TO_SLUG[requested];
      const itemCfg = ADMIN_SLUG_TO_ITEM[slug];
      if (itemCfg && canAccessAdminModule(user, itemCfg)) {
        setActiveTab(requested);
        setUnauthorizedTarget(null);
      } else if (itemCfg) {
        setActiveTab(requested);
        setUnauthorizedTarget(itemCfg);
      }
      return;
    }
    const fallback = firstAuthorizedTab;
    if (fallback) {
      setActiveTab(fallback);
      setUnauthorizedTarget(null);
      const nextHash = `#admin/${ADMIN_TAB_TO_SLUG[fallback]}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', nextHash);
      }
    } else {
      setUnauthorizedTarget(ADMIN_SLUG_TO_ITEM['overview']);
    }
  };

  useEffect(() => {
    syncFromLocation();
    const onHashOrPop = () => syncFromLocation();
    window.addEventListener('hashchange', onHashOrPop);
    window.addEventListener('popstate', onHashOrPop);
    return () => {
      window.removeEventListener('hashchange', onHashOrPop);
      window.removeEventListener('popstate', onHashOrPop);
    };
  }, [user, firstAuthorizedTab]);

  const navigateToTab = (tabId: AdminModuleKey) => {
    const slug = ADMIN_TAB_TO_SLUG[tabId] || 'overview';
    const itemCfg = ADMIN_SLUG_TO_ITEM[slug];
    setMobileDrawerOpen(false);
    if (itemCfg && !canAccessAdminModule(user, itemCfg)) {
      setUnauthorizedTarget(itemCfg);
      setActiveTab(tabId);
      window.location.hash = `#admin/${slug}`;
      return;
    }
    setUnauthorizedTarget(null);
    setActiveTab(tabId);
    const targetHash = `#admin/${slug}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  };

  const toggleCategory = (catId: SidebarCategoryId) => {
    setCollapsedCategories((prev) => ({ ...prev, [catId]: !prev[catId] }));
  };

  useEffect(() => {
    loadAdminData();
  }, [activeTab, user.id]);

  const loadAdminData = async () => {
    setLoading(true);
    try {
      const [oRes, rRes, bRes, mRes, aRes, fRes, dRes, cRes, ctRes, cfRes, sysFeat] = await Promise.all([
        canLoadOverview ? api.getAdminOverview().catch(() => null) : Promise.resolve(null),
        canLoadReviews ? api.getPendingReviews().catch(() => ({ pending: [] })) : Promise.resolve({ pending: [] }),
        canLoadPayouts ? api.getPayoutBatches().catch(() => ({ batches: [] })) : Promise.resolve({ batches: [] }),
        canLoadMembers
          ? api.getAdminMembers().catch(() => ({ members: [] }))
          : Promise.resolve({ members: [] }),
        canLoadAudit ? api.getAuditLogs().catch(() => ({ logs: [] })) : Promise.resolve({ logs: [] }),
        canLoadFraud ? api.getFraudFlags().catch(() => ({ flags: [] })) : Promise.resolve({ flags: [] }),
        canLoadDisputes ? api.getDisputes().catch(() => ({ disputes: [] })) : Promise.resolve({ disputes: [] }),
        api.getCategories().catch(() => ({ categories: [] })),
        canLoadClientTasks
          ? api.getAdminClientTasks('PENDING_APPROVAL').catch(() => ({ stats: { pendingApprovals: 0 } } as any))
          : Promise.resolve({ stats: { pendingApprovals: 0 } } as any),
        canLoadCompanyFunds
          ? api.getAdminCompanyFunds().catch(() => ({ allocations: [], summary: null } as any))
          : Promise.resolve({ allocations: [], summary: null }),
        canLoadOverview ? api.getSystemFeatures().catch(() => null) : Promise.resolve(null),
      ]);

      setOverview(oRes);
      if (canLoadOverview && (sysFeat as any)?.isStaging === true) {
        const fixturesRes = await api.getAdminStagingFixtures().catch(() => null);
        setStagingFixtures(fixturesRes);
      } else {
        setStagingFixtures(null);
      }
      setPendingReviews(rRes.pending || []);
      setPayoutBatches(bRes.batches || []);
      setMembers(mRes.members || []);
      setAuditLogs(aRes.logs || []);
      setFraudFlags(fRes.flags || []);
      setDisputes(dRes.disputes || []);
      setCategories(cRes.categories || []);
      setPendingClientTasksCount(ctRes?.stats?.pendingApprovals || 0);
      const activeAllocs = (cfRes?.allocations || []).filter(
        (f: CompanyFundingAllocation) => f.status === 'ACTIVE' && Boolean(f.verified_by) && Boolean(f.approved_by)
      );
      setActiveCompanyFunds(activeAllocs);
      if (activeAllocs.length > 0 && !activeAllocs.some((f: CompanyFundingAllocation) => f.id === newTaskFundingSourceId)) {
        setNewTaskFundingSourceId(activeAllocs[0].id);
      }
      if (cfRes?.summary) {
        setPendingCompanyFundsCount(
          (cfRes.summary.pendingVerificationCount || 0) + (cfRes.summary.pendingApprovalCount || 0)
        );
      }
      if ((cRes.categories || []).length > 0 && !newTaskCategory) {
        setNewTaskCategory(cRes.categories[0].id);
      }
    } catch (err: any) {
      console.error('Failed to load admin data:', err);
    } finally {
      setLoading(false);
      setAnalyticsRefreshKey((k) => k + 1);
    }
  };

  const handleReviewDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inspectSubmission) return;
    setActionLoading(true);
    setBannerMessage(null);
    try {
      const res = await api.submitReviewDecision(inspectSubmission.id, {
        verdict: reviewVerdict,
        feedback: reviewFeedback,
        rejectionReasonCode: reviewVerdict === 'REJECTED' ? rejectionCode : undefined,
      });
      setBannerMessage({ type: 'success', text: res.message });
      setInspectSubmission(null);
      setReviewFeedback('');
      loadAdminData();
      onRefresh();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleGenerateFridayBatch = async () => {
    setActionLoading(true);
    setBannerMessage(null);
    try {
      const res = await api.generatePayoutBatch(payoutCurrency);
      setBannerMessage({ type: 'success', text: res.message });
      loadAdminData();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleApproveBatch = async (batchId: string) => {
    setActionLoading(true);
    setBannerMessage(null);
    try {
      const res = await api.approvePayoutBatch(batchId);
      setBannerMessage({ type: 'success', text: res.message });
      loadAdminData();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleRequestExecuteBatch = (batchId: string) => {
    const extRef = (batchExtRefs[batchId] || '').trim();
    if (extRef.length < 6) {
      setBannerMessage({
        type: 'error',
        text: t('admin.payouts.extRefRequiredError'),
      });
      return;
    }
    setConfirmExecuteBatchId(batchId);
  };

  const handleConfirmExecuteBatch = async () => {
    if (!confirmExecuteBatchId) return;
    const batchId = confirmExecuteBatchId;
    const extRef = (batchExtRefs[batchId] || '').trim();
    setConfirmExecuteBatchId(null);
    setActionLoading(true);
    setBannerMessage(null);
    try {
      const defaultBatchChan = 'MANUAL_TREASURY_USD';
      const res = await api.executePayoutBatch(batchId, {
        externalBatchReference: extRef,
        payoutChannel: batchPayoutChannels[batchId] || defaultBatchChan,
      });
      setBannerMessage({ type: 'success', text: res.message });
      loadAdminData();
      onRefresh();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionLoading(true);
    setBannerMessage(null);
    try {
      const res = await api.createTask({
        categoryId: newTaskCategory,
        fundingSourceId: newTaskFundingSourceId || undefined,
        title: newTaskTitle,
        description: newTaskDescription,
        instructions: newTaskInstructions,
        rewardAmount: dollarsToCents(Number(newTaskReward)),
        maxAssignments: Number(newTaskMaxSlots),
        estimatedMinutes: Number(newTaskEstimatedMin),
        deadlineHours: Number(newTaskDeadlineHours),
        evidenceRequirements: newTaskEvidence,
      });
      setBannerMessage({ type: 'success', text: res.message });
      setShowCreateTaskModal(false);
      setNewTaskTitle('');
      setNewTaskDescription('');
      setNewTaskInstructions('');
      setNewTaskEvidence('');
      loadAdminData();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleRunTests = async () => {
    setActionLoading(true);
    try {
      const res = await api.runAutomatedTests();
      setTestResults(res);
      setBannerMessage({
        type: 'success',
        text: t('admin.tests.finishedBanner', { passed: res.passed, total: res.total }),
      });
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleToggleMemberStatus = async (id: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    try {
      await api.updateMemberStatus(id, nextStatus);
      setBannerMessage({ type: 'success', text: t('admin.members.statusUpdated', { status: tStatus(nextStatus) }) });
      loadAdminData();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    }
  };

  const handleVerifyKYC = async (id: string, status: 'VERIFIED' | 'REJECTED') => {
    try {
      await api.updateMemberKYC(id, status);
      setBannerMessage({ type: 'success', text: t('admin.members.kycUpdated', { status: tStatus(status) }) });
      loadAdminData();
    } catch (err: any) {
      setBannerMessage({ type: 'error', text: err.message });
    }
  };

  const getBadgeCount = (badgeType?: AdminSidebarItemConfig['badgeType']): number => {
    switch (badgeType) {
      case 'REVIEWS':
        return pendingReviews.length;
      case 'COMPANY_FUNDING':
        return pendingCompanyFundsCount;
      case 'CLIENT_TASKS':
        return pendingClientTasksCount;
      case 'FRAUD':
        return fraudFlags.length + disputes.length;
      default:
        return 0;
    }
  };

  const getItemLabel = (item: AdminSidebarItemConfig): string => {
    return t(item.labelKey);
  };

  // Active Breadcrumb calculation
  const activeBreadcrumb = useMemo(() => {
    for (const cat of visibleCategories) {
      const match = cat.items.find((it) => it.id === activeTab);
      if (match) {
        return {
          categoryLabel: t(cat.labelKey),
          itemLabel: getItemLabel(match),
        };
      }
    }
    const slug = ADMIN_TAB_TO_SLUG[activeTab] || 'overview';
    const item = ADMIN_SLUG_TO_ITEM[slug];
    return {
      categoryLabel: t('adminSidebar.navigation'),
      itemLabel: item ? getItemLabel(item) : activeTab,
    };
  }, [visibleCategories, activeTab, t]);

  const roleBadgeLabel = useMemo(() => {
    if (user.rbacRoles && user.rbacRoles.length > 0) {
      return user.rbacRoles.map((r) => r.roleName).join(' · ');
    }
    return (user.roles || []).map((r) => r.replace(/^ROLE_/, '')).join(' · ') || 'Staff';
  }, [user]);

  const departmentBadgeLabel = useMemo(() => {
    const d = user.department;
    if (!d) return '';
    if (language === 'en') return d.nameEn || d.name || d.nameFr || d.code;
    if (language === 'ln') return d.nameLn || d.nameFr || d.name || d.code;
    return d.nameFr || d.name || d.nameEn || d.code;
  }, [user.department, language]);

  const filteredSidebarCategories = useMemo(() => {
    const q = sidebarSearch.trim().toLowerCase();
    if (!q) return visibleCategories;
    return visibleCategories
      .map((cat) => {
        const catMatches = t(cat.labelKey).toLowerCase().includes(q);
        const items = cat.items.filter(
          (item) =>
            catMatches ||
            getItemLabel(item).toLowerCase().includes(q) ||
            item.slug.toLowerCase().includes(q)
        );
        return { ...cat, items };
      })
      .filter((cat) => cat.items.length > 0);
  }, [visibleCategories, sidebarSearch, t]);

  const renderSidebarNav = (compactMode: boolean) => (
    <nav aria-label={t('adminSidebar.navigation')} className="space-y-4">
      {!compactMode && (
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5 pointer-events-none" />
          <input
            type="text"
            value={sidebarSearch}
            onChange={(e) => setSidebarSearch(e.target.value)}
            placeholder={t('adminSidebar.searchPlaceholder')}
            aria-label={t('adminSidebar.searchPlaceholder')}
            className="w-full pl-8 pr-6 py-1.5 rounded-xl bg-slate-900/90 border border-slate-800 text-[11px] text-white placeholder-slate-500 focus:outline-none focus:border-amber-500/40"
          />
          {sidebarSearch && (
            <button
              type="button"
              onClick={() => setSidebarSearch('')}
              className="absolute right-2 top-2 text-slate-400 hover:text-white text-[10px]"
              aria-label={t('common.reset')}
            >
              ✕
            </button>
          )}
        </div>
      )}

      {filteredSidebarCategories.length === 0 ? (
        <div className="px-2 py-4 text-center text-[11px] text-slate-500">
          {t('adminSidebar.noMatch')}
        </div>
      ) : (
        filteredSidebarCategories.map((cat) => {
          const isCatCollapsed = !sidebarSearch.trim() && Boolean(collapsedCategories[cat.id]);
          return (
            <div key={cat.id} className="space-y-1">
              {!compactMode ? (
                <button
                  type="button"
                  onClick={() => toggleCategory(cat.id)}
                  className="w-full flex items-center justify-between px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 hover:text-amber-300 transition-colors"
                >
                  <span className="truncate">{t(cat.labelKey)}</span>
                  {isCatCollapsed ? (
                    <ChevronRight className="w-3 h-3 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3 h-3 shrink-0" />
                  )}
                </button>
              ) : (
                <div className="border-t border-slate-800/80 my-2" />
              )}

              {(!isCatCollapsed || compactMode) && (
                <div className="space-y-1">
                  {cat.items.map((item) => {
                    const IconComp = SIDEBAR_ICON_MAP[item.icon] || LayoutDashboard;
                    const isActive = !unauthorizedTarget && activeTab === item.id;
                    const badge = getBadgeCount(item.badgeType);
                    const label = getItemLabel(item);

                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => navigateToTab(item.id)}
                        title={compactMode ? label : undefined}
                        className={`w-full flex items-center ${
                          compactMode ? 'justify-center px-2 py-2.5' : 'justify-between px-3 py-2'
                        } rounded-xl text-xs font-semibold transition-all ${
                          isActive
                            ? 'bg-gradient-to-r from-amber-500/20 to-amber-500/5 text-amber-300 border border-amber-500/40 shadow-sm'
                            : 'text-slate-300 hover:text-white hover:bg-slate-800/70 border border-transparent'
                        }`}
                      >
                        <div className={`flex items-center ${compactMode ? '' : 'gap-2.5 min-w-0'}`}>
                          <IconComp className={`w-4 h-4 shrink-0 ${isActive ? 'text-amber-400' : 'text-slate-400'}`} />
                          {!compactMode && <span className="truncate">{label}</span>}
                        </div>
                        {!compactMode && badge > 0 && (
                          <span className="ml-2 px-1.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 text-[10px] font-mono shrink-0">
                            {badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })
      )}
    </nav>
  );

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6">
      <div className="flex flex-col lg:flex-row gap-6 items-start">
        {/* DESKTOP COLLAPSIBLE SIDEBAR */}
        <aside
          className={`hidden lg:flex flex-col shrink-0 rounded-2xl bg-[#101827] border border-slate-800 p-3 sticky top-20 transition-all duration-200 ${
            sidebarCollapsed ? 'w-16' : 'w-64'
          }`}
        >
          <div
            className={`flex items-center ${
              sidebarCollapsed ? 'justify-center' : 'justify-between px-2'
            } pb-3 mb-3 border-b border-slate-800`}
          >
            {!sidebarCollapsed && (
              <div className="flex items-center gap-2 min-w-0">
                <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0" />
                <span className="text-xs font-bold text-white tracking-wide truncate">
                  {t('adminSidebar.navigation')}
                </span>
              </div>
            )}
            <button
              type="button"
              onClick={() => setSidebarCollapsed((c) => !c)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title={sidebarCollapsed ? t('adminSidebar.expand') : t('adminSidebar.collapse')}
              aria-label={sidebarCollapsed ? t('adminSidebar.expand') : t('adminSidebar.collapse')}
            >
              {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
          </div>

          <div className="max-h-[calc(100vh-11rem)] overflow-y-auto pr-0.5">
            {renderSidebarNav(sidebarCollapsed)}
          </div>
        </aside>

        {/* MOBILE DRAWER OVERLAY */}
        {mobileDrawerOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div
              className="fixed inset-0 bg-black/75 backdrop-blur-sm"
              onClick={() => setMobileDrawerOpen(false)}
            />
            <div className="relative w-72 max-w-[85vw] bg-[#101827] border-r border-slate-800 p-4 overflow-y-auto z-10 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-amber-400" />
                  <span className="text-xs font-bold text-white">{t('adminSidebar.navigation')}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileDrawerOpen(false)}
                  className="p-1 text-slate-400 hover:text-white"
                  aria-label="Close navigation"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {renderSidebarNav(false)}
            </div>
          </div>
        )}

        {/* MAIN CONTENT WORKSPACE */}
        <div className="flex-1 min-w-0 w-full space-y-6">
          {/* CONSOLE HEADER & BREADCRUMBS */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800">
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                <button
                  type="button"
                  onClick={() => setMobileDrawerOpen(true)}
                  className="lg:hidden inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-800 text-amber-300 border border-slate-700 font-semibold mr-1"
                >
                  <Menu className="w-3.5 h-3.5" />
                  <span>{t('nav.menu')}</span>
                </button>
                <span>{t('admin.consoleTitle')}</span>
                <span>/</span>
                <span>{activeBreadcrumb.categoryLabel}</span>
                <span>/</span>
                <span className="text-amber-300 font-semibold">{activeBreadcrumb.itemLabel}</span>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-lg sm:text-xl font-bold text-white font-display truncate">
                  {activeBreadcrumb.itemLabel}
                </h1>
                <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-md bg-amber-500/20 text-amber-300 border border-amber-500/40">
                  {roleBadgeLabel}
                </span>
                {departmentBadgeLabel && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-0.5 rounded-md bg-sky-950/70 text-sky-300 border border-sky-800/70">
                    <Network className="w-3 h-3" />
                    <span>{departmentBadgeLabel}</span>
                  </span>
                )}
                <span
                  className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded-md bg-slate-800 text-slate-300 border border-slate-700"
                  title={`Release ${APP_VERSION} (${APP_RELEASE_DATE})`}
                >
                  v{APP_VERSION}
                </span>
              </div>

              <p className="text-xs text-slate-400">
                {t('admin.loggedInAs', { email: user.email, version: APP_VERSION })}
              </p>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <PermissionGate user={user} permission="tasks.create">
                {canCreateFundedTask && (
                  <button
                    type="button"
                    onClick={() => setShowCreateTaskModal(true)}
                    className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-1.5"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('admin.createTaskBtn')}</span>
                  </button>
                )}
              </PermissionGate>

              <button
                type="button"
                onClick={loadAdminData}
                className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl transition-colors"
                title={t('admin.refreshConsoleTitle')}
              >
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {bannerMessage && (
            <div
              className={`p-4 rounded-xl text-xs flex items-center justify-between gap-3 ${
                bannerMessage.type === 'success'
                  ? 'bg-emerald-950/60 border border-emerald-800 text-emerald-200'
                  : 'bg-red-950/60 border border-red-800 text-red-200'
              }`}
            >
              <span>{bannerMessage.text}</span>
              <button
                type="button"
                onClick={() => setBannerMessage(null)}
                className="text-xs opacity-75 hover:opacity-100 font-bold"
              >
                ✕
              </button>
            </div>
          )}

          {/* UNAUTHORIZED DIRECT URL / MODULE ACCESS PROTECTION */}
          {unauthorizedTarget ? (
            <UnauthorizedAccessView
              requiredPermissions={unauthorizedTarget.anyOf}
              moduleLabel={getItemLabel(unauthorizedTarget)}
              onBack={firstAuthorizedTab ? () => navigateToTab(firstAuthorizedTab) : undefined}
            />
          ) : (
            <>
              {/* MODULE: OVERVIEW */}
              {activeTab === 'OVERVIEW' && (
                <RequirePermission
                  user={user}
                  anyOf={['dashboard.view', 'reports.view']}
                  moduleLabel={t('admin.tab.OVERVIEW')}
                >
                  <div className="space-y-8">
                    <AdminAnalyticsSection refreshTrigger={analyticsRefreshKey} />

                    {overview && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                              <Database className="w-4 h-4 text-amber-400" />
                              <span>{t('admin.overview.reserveTitle')}</span>
                            </h3>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                                overview.companyReserveFund && (overview.companyReserveFund.remaining_amount ?? 0) > 0
                                  ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                  : overview.companyReserveFund?.pendingCount > 0
                                  ? 'bg-amber-950 text-amber-300 border-amber-800'
                                  : 'bg-slate-800 text-slate-300 border-slate-700'
                              }`}
                            >
                              {overview.companyReserveFund
                                ? (overview.companyReserveFund.remaining_amount ?? 0) > 0
                                  ? t('admin.overview.reserveActive')
                                  : overview.companyReserveFund.activeCount === 0 && overview.companyReserveFund.pendingCount > 0
                                  ? t('admin.overview.reservePending')
                                  : t('admin.overview.reserveDepleted')
                                : t('admin.overview.reserveNone')}
                            </span>
                          </div>
                          <p className="text-xs text-slate-300 leading-relaxed">
                            {overview.companyReserveFund?.notes || t('admin.overview.reserveFallbackNote')}
                          </p>
                          <div className="text-xs font-mono text-slate-400 space-y-1 pt-1">
                            {(() => {
                              const resCur = overview.companyReserveFund?.currency || 'USD';
                              return (
                                <>
                                  <div>{t('admin.overview.authorizedBudget', { amount: formatMoney(overview.companyReserveFund?.allocated_amount ?? 0, resCur) })}</div>
                                  <div>{t('admin.overview.activeAvailableReserve', { amount: formatMoney(overview.companyReserveFund?.remaining_amount ?? 0, resCur) })}</div>
                                  <div>{t('admin.overview.reservedInTasks', { amount: formatMoney(overview.companyReserveFund?.reserved_amount ?? 0, resCur) })}</div>
                                  <div>{t('admin.overview.spentOnRewards', { amount: formatMoney(overview.companyReserveFund?.spent_amount ?? 0, resCur) })}</div>
                                </>
                              );
                            })()}
                          </div>
                          {canLoadCompanyFunds && (
                            <div className="pt-1">
                              <button
                                type="button"
                                onClick={() => navigateToTab('COMPANY_FUNDING')}
                                className="text-xs font-semibold text-amber-400 hover:text-amber-300 underline"
                              >
                                {t('admin.overview.manageAllocationsBtn')}
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                              <ShieldCheck className="w-4 h-4 text-amber-400" />
                              <span>{t('admin.overview.pesapalTitle')}</span>
                            </h3>
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                                  overview.pesapalGateway?.liveUsdVerified
                                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                    : 'bg-amber-950 text-amber-300 border-amber-800'
                                }`}
                              >
                                {t('admin.overview.pesapalAdapter', {
                                  env: (
                                    overview.pesapalGateway?.modeLabel ||
                                    overview.pesapalGateway?.environment ||
                                    'TEST'
                                  ).toUpperCase(),
                                })}
                              </span>
                              <span
                                className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded border ${
                                  overview.pesapalGateway?.operationalStatus === 'VERIFIED_LIVE'
                                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                    : 'bg-slate-900 text-amber-300 border-amber-800/70'
                                }`}
                              >
                                {overview.pesapalGateway?.operationalStatus === 'TEMPORARILY_UNAVAILABLE'
                                  ? t('landing.paymentTemporarilyUnavailable')
                                  : overview.pesapalGateway?.liveUsdVerified
                                    ? 'LIVE USD VERIFIED'
                                    : t('landing.paymentPendingLiveUsd')}
                              </span>
                            </div>
                          </div>
                          <p className="text-xs text-slate-300 leading-relaxed">
                            {overview.pesapalGateway?.notes || t('admin.overview.pesapalDefaultNotes')}
                          </p>
                          <div className="text-[11px] text-slate-400 space-y-1">
                            <div className="font-mono text-slate-300 truncate">
                              {t('admin.overview.pesapalCallback', { url: overview.pesapalGateway?.callbackUrl || '/api/payments/pesapal/callback' })}
                            </div>
                            <strong className="text-slate-300 block pt-1">{t('admin.overview.pesapalChannelsTitle')}</strong>
                            {Array.isArray(overview.pesapalGateway?.supportedChannels) ? (
                              overview.pesapalGateway.supportedChannels.length > 0 ? (
                                overview.pesapalGateway.supportedChannels.map((ch: string, idx: number) => (
                                  <div key={idx} className="flex items-center gap-1.5">
                                    <span className="text-amber-400">·</span>
                                    <span>{ch}</span>
                                  </div>
                                ))
                              ) : (
                                <div className="flex items-center gap-1.5 text-slate-400">
                                  <span className="text-amber-400">·</span>
                                  <span>{t('admin.overview.pesapalDisabledChannels')}</span>
                                </div>
                              )
                            ) : (
                              [
                                t('admin.overview.pesapalChannelCard'),
                                t('admin.overview.pesapalChannelHosted'),
                              ].map((ch: string, idx: number) => (
                                <div key={idx} className="flex items-center gap-1.5">
                                  <span className="text-amber-400">·</span>
                                  <span>{ch}</span>
                                </div>
                              ))
                            )}
                            <div className="flex items-center gap-1.5">
                              <span className="text-amber-400">·</span>
                              <span>
                                {t('admin.overview.pesapalPayoutLine', {
                                  env: (
                                    overview.pesapalGateway?.modeLabel ||
                                    overview.pesapalGateway?.environment ||
                                    'TEST'
                                  ).toUpperCase(),
                                })}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {stagingFixtures && (
                      <div className="p-6 rounded-2xl bg-[#101827] border border-sky-500/30 space-y-4">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
                          <div>
                            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                              <Database className="w-4 h-4 text-sky-400" />
                              <span>{t('admin.stagingFixtures.title')}</span>
                            </h3>
                            <p className="text-xs text-slate-400 mt-0.5">{t('admin.stagingFixtures.subtitle')}</p>
                          </div>
                          <span className="self-start text-[10px] font-mono font-bold px-2.5 py-1 rounded bg-sky-950/60 text-sky-300 border border-sky-700/60">
                            {t('admin.stagingFixtures.badge')}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
                          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-slate-200">
                            {t('admin.stagingFixtures.tasksCount', { count: stagingFixtures.taskTotalCount })}
                          </div>
                          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-slate-200">
                            {t('admin.stagingFixtures.businessesCount', { count: stagingFixtures.businessTotalCount })}
                          </div>
                          <div className="p-3 rounded-xl bg-emerald-950/30 border border-emerald-700/40 text-emerald-300">
                            {t('admin.stagingFixtures.isolationOk')}
                          </div>
                        </div>

                        {(stagingFixtures.tasks.length > 0 || stagingFixtures.businesses.length > 0) && (
                          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                            <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800/80 space-y-1.5">
                              {stagingFixtures.tasks.slice(0, 5).map((taskItem) => (
                                <div key={taskItem.id} className="flex items-center justify-between gap-2 text-slate-300">
                                  <span className="truncate">{taskItem.title}</span>
                                  <span className="font-mono text-[10px] text-amber-300 shrink-0">
                                    {tStatus(taskItem.status)}
                                  </span>
                                </div>
                              ))}
                            </div>
                            <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800/80 space-y-1.5">
                              {stagingFixtures.businesses.slice(0, 5).map((bizItem) => (
                                <div key={bizItem.id} className="flex items-center justify-between gap-2 text-slate-300">
                                  <span className="truncate">{bizItem.business_name}</span>
                                  <span className="font-mono text-[10px] text-sky-300 shrink-0">
                                    {tStatus(bizItem.verification_status || bizItem.record_type || 'VERIFIED')}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: SUBMISSION QA QUEUE */}
              {activeTab === 'REVIEWS' && (
                <RequirePermission
                  user={user}
                  anyOf={['submissions.view', 'submissions.review']}
                  moduleLabel={t('admin.tab.REVIEWS')}
                >
                  <div className="space-y-6">
                    <div className="flex items-center justify-between">
                      <div>
                        <h2 className="text-base font-bold text-white font-display">{t('admin.qa.title')}</h2>
                        <p className="text-xs text-slate-400">{t('admin.qa.subtitle')}</p>
                      </div>
                      <span className="text-xs font-mono text-amber-400 font-semibold">
                        {t('admin.qa.pendingCount', { count: pendingReviews.length })}
                      </span>
                    </div>

                    {pendingReviews.length === 0 ? (
                      <div className="p-12 text-center rounded-2xl bg-[#101827] border border-slate-800">
                        <p className="text-sm font-semibold text-slate-300">{t('admin.qa.empty')}</p>
                        <p className="text-xs text-slate-400 mt-1">{t('admin.qa.emptySub')}</p>
                      </div>
                    ) : (
                      <div className="space-y-4">
                        {pendingReviews.map((sub) => (
                          <div
                            key={sub.id}
                            className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4"
                          >
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
                              <div>
                                <div className="flex items-center gap-2">
                                  <span className="text-[11px] text-amber-400 font-semibold">{t('admin.qa.submissionBadge', { id: sub.id })}</span>
                                  {language === 'en' && (sub as any).translationMissing && (
                                    <span className="px-2 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-amber-300 text-[10px] font-semibold">
                                      {t('common.translationUnavailableBadge')}
                                    </span>
                                  )}
                                </div>
                                <h3 className="text-base font-bold text-white font-display">{sub.task_title}</h3>
                                <div className="text-xs text-slate-400 mt-0.5">
                                  {t('admin.qa.memberLine', {
                                    name: `${sub.first_name} ${sub.last_name}`,
                                    email: sub.member_email,
                                    contact: sub.payout_phone || sub.member_email,
                                  })}
                                </div>
                              </div>

                              <div className="flex items-center gap-4">
                                <div className="text-right font-mono">
                                  <div className="text-base font-bold text-amber-300 tabular-nums">
                                    {formatMoney(sub.reward_amount, sub.currency || 'USD')}
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    {t('admin.qa.liveApprovalLabel')}
                                  </div>
                                </div>

                                {canGradeReviews && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setInspectSubmission(sub);
                                      setReviewVerdict('APPROVED');
                                      setReviewFeedback(t('admin.qa.defaultFeedback'));
                                    }}
                                    className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-1.5"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                    <span>{t('admin.qa.inspectGradeBtn')}</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800/80 space-y-1">
                                <div className="text-[10px] text-slate-400 font-semibold uppercase">{t('admin.qa.evidenceGuidelines')}</div>
                                <div className="text-slate-300 leading-relaxed">{sub.evidence_requirements}</div>
                              </div>

                              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800/80 space-y-1">
                                <div className="text-[10px] text-slate-400 font-semibold uppercase">{t('admin.qa.memberExcerpt')}</div>
                                <div className="text-slate-200 leading-relaxed italic line-clamp-3">"{sub.submission_text}"</div>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: FRIDAY PAYOUT ENGINE */}
              {activeTab === 'PAYOUTS' && (
                <RequirePermission
                  user={user}
                  anyOf={['payouts.view', 'payouts.prepare', 'payouts.approve', 'payouts.reject', 'payouts.execute', 'finance.reconcile']}
                  moduleLabel={t('admin.tab.PAYOUTS')}
                >
                  <div className="space-y-6">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-6 rounded-2xl bg-[#101827] border border-slate-800">
                      <div>
                        <h2 className="text-base font-bold text-white font-display">{t('admin.payouts.title')}</h2>
                        <p className="text-xs text-slate-400">{t('admin.payouts.subtitle')}</p>
                      </div>

                      {canPreparePayouts && (
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="px-3 py-2.5 text-xs font-mono font-bold rounded-xl bg-slate-900 border border-slate-700 text-amber-300">
                            USD ($)
                          </span>
                          <button
                            type="button"
                            onClick={handleGenerateFridayBatch}
                            disabled={actionLoading}
                            className="px-5 py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all whitespace-nowrap disabled:opacity-50"
                          >
                            {t('admin.payouts.generateBtn', { currency: payoutCurrency })}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="space-y-4">
                      <h3 className="text-sm font-bold text-white font-display">{t('admin.payouts.historyTitle')}</h3>

                      {payoutBatches.length === 0 ? (
                        <div className="p-12 text-center rounded-2xl bg-[#101827] border border-slate-800">
                          <p className="text-sm font-semibold text-slate-300">{t('admin.payouts.empty')}</p>
                          <p className="text-xs text-slate-400 mt-1">{t('admin.payouts.emptyHint')}</p>
                        </div>
                      ) : (
                        <div className="space-y-4">
                          {payoutBatches.map((b) => {
                            const batchCur = b.currency || 'USD';
                            const preparerId = (b as any).created_by || (b as any).generated_by;
                            const isSelfPreparer = Boolean(preparerId && preparerId === user.id);
                            return (
                              <div key={b.id} className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
                                  <div>
                                    <div className="text-[11px] text-amber-400 font-semibold">{b.batch_reference} · {batchCur}</div>
                                    <h4 className="text-base font-bold text-white font-display">
                                      {t('admin.payouts.scheduledDate', { date: b.scheduled_payout_date })}
                                    </h4>
                                  </div>

                                  <div className="flex items-center gap-3">
                                    <div className="text-right font-mono">
                                      <div className="text-base font-bold text-white tabular-nums">
                                        {formatMoney(b.total_amount, batchCur)}
                                      </div>
                                      <div className="text-[10px] text-slate-400">
                                        {t('admin.payouts.recipients', { count: b.total_recipients })}
                                      </div>
                                    </div>

                                    <span
                                      className={`px-2.5 py-1 text-xs font-semibold rounded-md border ${
                                        b.status === 'COMPLETED'
                                          ? 'bg-emerald-950 border-emerald-700 text-emerald-300'
                                          : b.status === 'FINANCE_APPROVED'
                                          ? 'bg-sky-950 border-sky-700 text-sky-300'
                                          : b.status === 'RECONCILED'
                                          ? 'bg-amber-950 border-amber-700 text-amber-300'
                                          : 'bg-slate-800 border-slate-700 text-slate-300'
                                      }`}
                                    >
                                      {tStatus(b.status)}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                                  <div className="text-xs text-slate-400">
                                    {b.status === 'RECONCILED' && t('admin.payouts.reconciledDesc')}
                                    {b.status === 'FINANCE_APPROVED' && t('admin.payouts.approvedDesc')}
                                    {b.status === 'COMPLETED' && t('admin.payouts.completedDesc', { currency: batchCur })}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-2">
                                    {b.status === 'RECONCILED' && canApprovePayouts && (
                                      isSelfPreparer ? (
                                        <span
                                          title={t('admin.payouts.sodLockTitle')}
                                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-amber-300 font-semibold"
                                        >
                                          <Lock className="w-3 h-3" />
                                          <span>SoD: {t('admin.payouts.approveBtn')}</span>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => handleApproveBatch(b.id)}
                                          disabled={actionLoading}
                                          className="px-4 py-2 text-xs font-bold text-white bg-sky-600 hover:bg-sky-500 rounded-lg shadow-sm transition-all"
                                        >
                                          {t('admin.payouts.approveBtn')}
                                        </button>
                                      )
                                    )}

                                    {b.status === 'FINANCE_APPROVED' && canExecutePayouts && (
                                      !isOperationalCurrency(batchCur) ? (
                                        <span className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-slate-400">
                                          {t('wallet.legacyReadOnlyShort', { currency: batchCur })}
                                        </span>
                                      ) : (
                                        <>
                                          <select
                                            value={batchPayoutChannels[b.id] || 'MANUAL_TREASURY_USD'}
                                            onChange={(e) => setBatchPayoutChannels((p) => ({ ...p, [b.id]: e.target.value }))}
                                            className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-950 border border-slate-700 text-white"
                                          >
                                            <option value="MANUAL_TREASURY_USD">{t('adminWallets.wdrChannel.MANUAL_TREASURY_USD')}</option>
                                            <option value="USD_BANK_TRANSFER_MANUAL">{t('adminWallets.wdrChannel.USD_BANK_TRANSFER_MANUAL')}</option>
                                            <option value="USD_MOBILE_MONEY_MANUAL">{t('adminWallets.wdrChannel.USD_MOBILE_MONEY_MANUAL')}</option>
                                          </select>
                                          <input
                                            type="text"
                                            placeholder={t('admin.payouts.extRefPlaceholder')}
                                            value={batchExtRefs[b.id] || ''}
                                            onChange={(e) => setBatchExtRefs((p) => ({ ...p, [b.id]: e.target.value }))}
                                            className="px-3 py-1.5 text-xs rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                                          />
                                          <button
                                            type="button"
                                            onClick={() => handleRequestExecuteBatch(b.id)}
                                            disabled={actionLoading}
                                            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-lg shadow-md transition-all"
                                          >
                                            {t('admin.payouts.executeBtn')}
                                          </button>
                                        </>
                                      )
                                    )}

                                    {canExportPayoutCsv && (
                                      <a
                                        href={`/api/payouts/batches/${b.id}/export`}
                                        download
                                        className="px-3 py-2 text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors flex items-center gap-1.5"
                                      >
                                        <Download className="w-3.5 h-3.5" />
                                        <span>{t('admin.payouts.downloadCsvBtn')}</span>
                                      </a>
                                    )}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: WALLETS */}
              {activeTab === 'WALLETS' && (
                <RequirePermission
                  user={user}
                  anyOf={['wallets.view', 'finance.view', 'wallets.credit', 'wallets.debit', 'wallets.freeze', 'wallets.unfreeze', 'wallets.approve']}
                  moduleLabel={t('admin.tab.WALLETS')}
                >
                  <AdminWalletsTab currentUser={user} onBanner={setBannerMessage} />
                </RequirePermission>
              )}

              {/* MODULE: COMPANY FUNDING & RESERVES */}
              {activeTab === 'COMPANY_FUNDING' && (
                <RequirePermission
                  user={user}
                  anyOf={['funding.view', 'funding.manage', 'funding.verify', 'funding.approve']}
                  moduleLabel={t('admin.tab.COMPANY_FUNDING')}
                >
                  <AdminCompanyFundingTab
                    currentUser={user}
                    onBanner={setBannerMessage}
                    onFundsUpdated={loadAdminData}
                  />
                </RequirePermission>
              )}

              {/* MODULE: MEMBERS & KYC */}
              {activeTab === 'MEMBERS' && (
                <RequirePermission
                  user={user}
                  anyOf={['users.view', 'kyc.view', 'memberships.view']}
                  moduleLabel={t('admin.tab.MEMBERS')}
                >
                  <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                    <div className="flex items-center justify-between">
                      <h2 className="text-base font-bold text-white font-display">
                        {t('admin.members.title')}
                      </h2>
                      <span className="text-xs text-slate-400">
                        {t('admin.members.countLive', { count: members.length })}
                      </span>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                            <th className="py-2.5">{t('admin.members.colName')}</th>
                            <th className="py-2.5">{t('admin.members.colContact')}</th>
                            <th className="py-2.5">{t('admin.members.colNationalId')}</th>
                            <th className="py-2.5">{t('admin.members.colPlan')}</th>
                            <th className="py-2.5">{t('admin.members.colKyc')}</th>
                            <th className="py-2.5 text-right">{t('admin.members.colBalLive')}</th>
                            <th className="py-2.5 text-right">{t('admin.members.colActions')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60 font-mono">
                          {members.map((m) => (
                            <tr key={m.id} className="hover:bg-slate-900/40">
                              <td className="py-3 font-sans font-semibold text-white">
                                {m.first_name} {m.last_name}
                              </td>
                              <td className="py-3 text-slate-300 text-[11px]">
                                <div>{m.email}</div>
                                <div className="text-slate-400">{m.phone_number || m.payout_phone}</div>
                              </td>
                              <td className="py-3 text-slate-400 text-[11px]">{m.national_id || t('admin.members.pendingIdFallback')}</td>
                              <td className="py-3 font-sans">
                                <span className="text-[11px] text-amber-300 font-medium">{m.plan_name || t('admin.members.noPlan')}</span>
                              </td>
                              <td className="py-3 font-sans">
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                                    m.kyc_status === 'VERIFIED'
                                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                      : 'bg-slate-800 text-slate-400'
                                  }`}
                                >
                                  {tStatus(m.kyc_status || 'UNSUBMITTED')}
                                </span>
                              </td>
                              <td className="py-3 text-right font-bold text-white">
                                {formatMoney(m.available_balance || 0, m.wallet_currency || 'USD')}
                              </td>
                              <td className="py-3 text-right font-sans space-x-2">
                                {canVerifyKyc && m.kyc_status !== 'VERIFIED' && (
                                  <button
                                    type="button"
                                    onClick={() => handleVerifyKYC(m.id, 'VERIFIED')}
                                    className="px-2 py-1 text-[11px] bg-emerald-950 hover:bg-emerald-900 text-emerald-300 rounded border border-emerald-800"
                                  >
                                    {t('admin.members.verifyKycBtn')}
                                  </button>
                                )}
                                {canSuspendMembers && m.id !== user.id && (
                                  <button
                                    type="button"
                                    onClick={() => handleToggleMemberStatus(m.id, m.status)}
                                    className={`px-2 py-1 text-[11px] rounded ${
                                      m.status === 'ACTIVE'
                                        ? 'bg-slate-800 hover:bg-red-950 text-slate-300 hover:text-red-300'
                                        : 'bg-emerald-900 text-emerald-200'
                                    }`}
                                  >
                                    {m.status === 'ACTIVE' ? t('admin.members.suspendBtn') : t('admin.members.activateBtn')}
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: EXTERNAL CLIENTS */}
              {activeTab === 'CLIENTS' && (
                <RequirePermission
                  user={user}
                  anyOf={['clients.view', 'clients.manage']}
                  moduleLabel={t('admin.tab.CLIENTS')}
                >
                  <AdminClientsTab onBanner={setBannerMessage} />
                </RequirePermission>
              )}

              {/* MODULE: CLIENT TASK APPROVALS */}
              {activeTab === 'CLIENT_TASKS' && (
                <RequirePermission
                  user={user}
                  anyOf={['client_tasks.view', 'client_tasks.approve']}
                  moduleLabel={t('admin.tab.CLIENT_TASKS')}
                >
                  <AdminClientTasksTab
                    onBanner={setBannerMessage}
                    onStatsUpdated={(pending) => setPendingClientTasksCount(pending)}
                  />
                </RequirePermission>
              )}

              {/* MODULE: REFERRALS */}
              {activeTab === 'REFERRALS' && (
                <RequirePermission
                  user={user}
                  anyOf={['referrals.view', 'referrals.manage']}
                  moduleLabel={t('admin.tab.REFERRALS')}
                >
                  <AdminReferralsTab onBanner={setBannerMessage} />
                </RequirePermission>
              )}

              {/* MODULE: DIRECTORY */}
              {activeTab === 'DIRECTORY' && (
                <RequirePermission
                  user={user}
                  anyOf={['directory.view', 'directory.manage']}
                  moduleLabel={t('admin.directoryTab')}
                >
                  <AdminDirectoryTab currentUser={user} onBanner={setBannerMessage} />
                </RequirePermission>
              )}

              {/* MODULE: DISPUTES & FRAUD */}
              {activeTab === 'FRAUD' && (
                <RequirePermission
                  user={user}
                  anyOf={['fraud.view', 'fraud.investigate', 'disputes.view', 'disputes.manage']}
                  moduleLabel={t('admin.tab.FRAUD')}
                >
                  <div className="space-y-6">
                    {canLoadDisputes && (
                      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                        <h2 className="text-base font-bold text-white font-display">{t('admin.fraud.appealsTitle')}</h2>
                        {disputes.length === 0 ? (
                          <div className="text-xs text-slate-400 py-4 text-center">{t('admin.fraud.appealsEmpty')}</div>
                        ) : (
                          <div className="space-y-3">
                            {disputes.map((d) => (
                              <div key={d.id} className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
                                <div className="flex items-center justify-between text-xs">
                                  <div>
                                    <strong className="text-white">{d.first_name} {d.last_name}</strong> · {d.task_title}
                                  </div>
                                  <span className="font-mono text-amber-300 font-bold">
                                    {formatMoney(d.reward_amount, (d as any).currency || 'USD')}
                                  </span>
                                </div>
                                <p className="text-xs text-slate-300 italic">"{d.reason}"</p>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {canLoadFraud && (
                      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                        <h2 className="text-base font-bold text-white font-display">{t('admin.fraud.logsTitle')}</h2>
                        {fraudFlags.length === 0 ? (
                          <div className="text-xs text-slate-400 py-4 text-center">
                            {t('admin.fraud.logsEmpty')}
                          </div>
                        ) : (
                          <div className="space-y-3">
                            {fraudFlags.map((f) => (
                              <div key={f.id} className="p-4 rounded-xl bg-red-950/20 border border-red-900/60 text-xs space-y-1">
                                <div className="flex items-center justify-between">
                                  <span className="font-bold text-red-300">{f.flag_type} ({f.severity})</span>
                                  <span className="text-slate-400">{formatDateTime(f.created_at)}</span>
                                </div>
                                <div className="text-slate-300">{f.evidence_summary}</div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: AUDIT LOGS */}
              {activeTab === 'AUDIT' && (
                <RequirePermission
                  user={user}
                  permission="audit_logs.view"
                  moduleLabel={t('admin.tab.AUDIT')}
                >
                  <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                    <div>
                      <h2 className="text-base font-bold text-white font-display">{t('admin.audit.title')}</h2>
                      <p className="text-xs text-slate-400">{t('admin.audit.subtitle')}</p>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs font-mono">
                        <thead>
                          <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                            <th className="py-2">{t('admin.audit.colTimestamp')}</th>
                            <th className="py-2">{t('admin.audit.colActor')}</th>
                            <th className="py-2">{t('admin.audit.colAction')}</th>
                            <th className="py-2">{t('admin.audit.colResource')}</th>
                            <th className="py-2">{t('admin.audit.colDetails')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60 text-slate-300 text-[11px]">
                          {auditLogs.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="py-6 text-center text-slate-400 font-sans">
                                {t('admin.audit.empty')}
                              </td>
                            </tr>
                          ) : (
                            auditLogs.map((log) => (
                              <tr key={log.id} className="hover:bg-slate-900/40">
                                <td className="py-2.5 text-slate-400">{formatDateTime(log.created_at)}</td>
                                <td className="py-2.5 text-amber-300">{log.actor_email || t('common.system')}</td>
                                <td className="py-2.5 font-bold text-white">{log.action}</td>
                                <td className="py-2.5 text-slate-400">{log.resource_type}:{log.resource_id}</td>
                                <td className="py-2.5 text-slate-300 truncate max-w-xs">{log.details_json}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </RequirePermission>
              )}

              {/* MODULE: ADMINISTRATION -> USER MANAGEMENT */}
              {activeTab === 'USER_MANAGEMENT' && (
                <RequirePermission
                  user={user}
                  anyOf={[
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
                  ]}
                  moduleLabel={t('admin.tab.USER_MANAGEMENT')}
                >
                  <UserManagement
                    currentUser={user}
                    onBanner={setBannerMessage}
                    onRbacUpdated={async () => {
                      await onRefresh();
                      await loadAdminData();
                    }}
                  />
                </RequirePermission>
              )}

              {/* MODULE: ADMINISTRATION -> ROLES & PERMISSIONS */}
              {activeTab === 'ROLES_PERMISSIONS' && (
                <RequirePermission
                  user={user}
                  anyOf={[
                    'roles.view',
                    'roles.manage',
                    'permissions.view',
                    'permissions.manage',
                    'roles.assign_operational',
                    'roles.assign_financial',
                    'roles.assign_compliance',
                    'roles.assign_administrative',
                  ]}
                  moduleLabel={t('admin.tab.ROLES_PERMISSIONS')}
                >
                  <AdminRolesPermissionsTab
                    currentUser={user}
                    initialSubTab="ROLES"
                    onBanner={setBannerMessage}
                    onRbacUpdated={async () => {
                      await onRefresh();
                      await loadAdminData();
                    }}
                  />
                </RequirePermission>
              )}

              {/* MODULE: ADMINISTRATION -> DEPARTMENTS */}
              {activeTab === 'DEPARTMENTS' && (
                <RequirePermission
                  user={user}
                  anyOf={['departments.view', 'departments.manage', 'departments.assign']}
                  moduleLabel={t('admin.tab.DEPARTMENTS')}
                >
                  <AdminRolesPermissionsTab
                    currentUser={user}
                    initialSubTab="DEPARTMENTS"
                    onBanner={setBannerMessage}
                    onRbacUpdated={async () => {
                      await onRefresh();
                      await loadAdminData();
                    }}
                  />
                </RequirePermission>
              )}

              {/* MODULE: AUTOMATED TEST RUNNER */}
              {activeTab === 'TESTS' && (
                <RequirePermission
                  user={user}
                  permission="system.tests_run"
                  moduleLabel={t('admin.tab.TESTS')}
                >
                  <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-6">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
                      <div>
                        <h2 className="text-base font-bold text-white font-display">{t('admin.tests.title')}</h2>
                        <p className="text-xs text-slate-400">{t('admin.tests.subtitle')}</p>
                      </div>

                      {canRunPlatformTests && (
                        <button
                          type="button"
                          onClick={handleRunTests}
                          disabled={actionLoading}
                          className="px-5 py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50"
                        >
                          <Play className="w-3.5 h-3.5 fill-amber-950" />
                          <span>{actionLoading ? t('admin.tests.runningBtn') : t('admin.tests.runBtn')}</span>
                        </button>
                      )}
                    </div>

                    {!testResults ? (
                      <div className="p-8 text-center text-xs text-slate-400 space-y-2">
                        <p>{t('admin.tests.emptyHint')}</p>
                      </div>
                    ) : (
                      <div className="space-y-4">
                        <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between text-xs font-mono">
                          <div>
                            {t('admin.tests.assertionsLine', {
                              total: testResults.total,
                              passed: testResults.passed,
                              failed: testResults.failed,
                            })}
                            {Number(testResults.notExecuted || 0) > 0
                              ? t('admin.tests.notExecutedCount', { count: testResults.notExecuted })
                              : null}
                          </div>
                          <div className="text-slate-400">
                            {t('admin.tests.runTime', { time: new Date(testResults.timestamp).toLocaleTimeString(locale) })}
                          </div>
                        </div>

                        <div className="space-y-2">
                          {testResults.results?.map((tr: any) => (
                            <div key={tr.id} className="p-3.5 rounded-xl bg-slate-900/40 border border-slate-800/80 flex items-center justify-between text-xs">
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-2">
                                  <span className="font-mono text-amber-400 font-bold">{tr.id}</span>
                                  <span className="font-semibold text-white">{tr.name}</span>
                                  <span className="text-[10px] text-slate-400 font-mono">[{tr.category}]</span>
                                </div>
                                <div className="text-[11px] text-slate-400">{tr.details}</div>
                              </div>

                              <div className="flex items-center gap-3">
                                <span className="text-[10px] font-mono text-slate-400">{tr.durationMs}ms</span>
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                    tr.status === 'NOT_EXECUTED'
                                      ? 'bg-amber-950 text-amber-300 border border-amber-800'
                                      : tr.passed
                                      ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                      : 'bg-red-950 text-red-300 border border-red-800'
                                  }`}
                                >
                                  {tr.status === 'NOT_EXECUTED'
                                    ? t('admin.tests.statusNotExecuted')
                                    : tr.passed
                                    ? t('admin.tests.statusPassed')
                                    : t('admin.tests.statusFailed')}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </RequirePermission>
              )}
            </>
          )}
        </div>
      </div>

      {/* INLINE CONFIRMATION MODAL: FRIDAY BATCH SETTLEMENT (replaces window.confirm) */}
      {confirmExecuteBatchId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <h3 className="text-base font-bold text-white font-display">
              {t('admin.payouts.confirmExecTitle')}
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              {t('admin.payouts.confirmExecBody', {
                batchId: confirmExecuteBatchId,
                extRef: batchExtRefs[confirmExecuteBatchId] || '',
              })}
            </p>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setConfirmExecuteBatchId(null)}
                className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-xl"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={handleConfirmExecuteBatch}
                disabled={actionLoading}
                className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-xl"
              >
                {t('admin.payouts.executeBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: INSPECT & GRADE SUBMISSION */}
      {inspectSubmission && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="relative w-full max-w-2xl bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-white font-display">{t('admin.qa.modalTitle')}</h3>
                <div className="text-xs text-slate-400">{inspectSubmission.task_title}</div>
              </div>
              <button type="button" onClick={() => setInspectSubmission(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 text-xs">
              <div className="text-slate-400 uppercase text-[10px] font-semibold">{t('admin.qa.submittedNotes')}</div>
              <p className="text-slate-200 leading-relaxed italic">"{inspectSubmission.submission_text}"</p>
              {inspectSubmission.evidence_url && (
                <div className="pt-2">
                  <a
                    href={inspectSubmission.evidence_url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-amber-400 hover:underline flex items-center gap-1"
                  >
                    <span>{t('admin.qa.openAttachment')}</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </a>
                </div>
              )}
            </div>

            <form onSubmit={handleReviewDecision} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.qa.verdictLabel')}</label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setReviewVerdict('APPROVED')}
                    className={`py-2 px-3 rounded-xl text-xs font-bold border transition-colors ${
                      reviewVerdict === 'APPROVED'
                        ? 'bg-emerald-950 border-emerald-500 text-emerald-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}
                  >
                    {t('admin.qa.approveOption', {
                      amount: formatMoney(inspectSubmission.reward_amount, inspectSubmission.currency || 'USD'),
                      mode: t('admin.qa.modeCredit'),
                    })}
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewVerdict('REJECTED')}
                    className={`py-2 px-3 rounded-xl text-xs font-bold border transition-colors ${
                      reviewVerdict === 'REJECTED'
                        ? 'bg-red-950 border-red-500 text-red-300'
                        : 'bg-slate-900 border-slate-700 text-slate-400'
                    }`}
                  >
                    {t('admin.qa.rejectOption')}
                  </button>
                </div>
              </div>

              {reviewVerdict === 'REJECTED' && (
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.qa.rejectionCodeLabel')}</label>
                  <select
                    value={rejectionCode}
                    onChange={(e) => setRejectionCode(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    <option value="POOR_EVIDENCE_QUALITY">{t('admin.qa.reasonPoorQuality')}</option>
                    <option value="INCOMPLETE_REQUIREMENTS">{t('admin.qa.reasonIncomplete')}</option>
                    <option value="DUPLICATE_SUBMISSION">{t('admin.qa.reasonDuplicate')}</option>
                    <option value="INCORRECT_LOCATION">{t('admin.qa.reasonWrongLocation')}</option>
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.qa.writtenFeedbackLabel')}</label>
                <textarea
                  required
                  rows={3}
                  value={reviewFeedback}
                  onChange={(e) => setReviewFeedback(e.target.value)}
                  placeholder={t('admin.qa.feedbackPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setInspectSubmission(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md disabled:opacity-50"
                >
                  {t('admin.qa.confirmVerdictBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CREATE FUNDED TASK */}
      {showCreateTaskModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="relative w-full max-w-2xl bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('admin.createTask.modalTitle')}</h3>
              <button type="button" onClick={() => setShowCreateTaskModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form onSubmit={handleCreateTask} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.category')}</label>
                  <select
                    value={newTaskCategory}
                    onChange={(e) => setNewTaskCategory(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    {categories.map((c) => {
                      const catLabel =
                        language === 'en'
                          ? (c as any).name_en || c.name
                          : language === 'ln'
                          ? (c as any).name_ln || (c as any).name_fr || c.name
                          : (c as any).name_fr || c.name;
                      return (
                        <option key={c.id} value={c.id}>{catLabel}</option>
                      );
                    })}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    {t('admin.createTask.reward', { currency: 'USD' })}
                  </label>
                  <input
                    type="number"
                    required
                    min={0.5}
                    max={50000}
                    step={0.01}
                    placeholder="5.00"
                    value={newTaskReward}
                    onChange={(e) => setNewTaskReward(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.title')}</label>
                <input
                  type="text"
                  required
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder={t('admin.createTask.titlePlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.description')}</label>
                <textarea
                  required
                  rows={2}
                  value={newTaskDescription}
                  onChange={(e) => setNewTaskDescription(e.target.value)}
                  placeholder={t('admin.createTask.descriptionPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.instructions')}</label>
                <textarea
                  required
                  rows={3}
                  value={newTaskInstructions}
                  onChange={(e) => setNewTaskInstructions(e.target.value)}
                  placeholder={t('admin.createTask.instructionsPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.evidence')}</label>
                <textarea
                  required
                  rows={2}
                  value={newTaskEvidence}
                  onChange={(e) => setNewTaskEvidence(e.target.value)}
                  placeholder={t('admin.createTask.evidencePlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.maxSlots')}</label>
                  <input
                    type="number"
                    value={newTaskMaxSlots}
                    onChange={(e) => setNewTaskMaxSlots(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.estMin')}</label>
                  <input
                    type="number"
                    value={newTaskEstimatedMin}
                    onChange={(e) => setNewTaskEstimatedMin(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('admin.createTask.deadlineHours')}</label>
                  <input
                    type="number"
                    value={newTaskDeadlineHours}
                    onChange={(e) => setNewTaskDeadlineHours(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {t('admin.createTask.fundingSource')}
                </label>
                {activeCompanyFunds.length === 0 ? (
                  <div className="p-3 rounded-xl bg-red-950/50 border border-red-800 text-xs text-red-200 flex items-center justify-between gap-2">
                    <span>{t('admin.createTask.noFundsWarning')}</span>
                    {canLoadCompanyFunds && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowCreateTaskModal(false);
                          navigateToTab('COMPANY_FUNDING');
                        }}
                        className="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-300 font-bold whitespace-nowrap border border-amber-500/40"
                      >
                        {t('admin.createTask.openFundingBtn')}
                      </button>
                    )}
                  </div>
                ) : (
                  <select
                    value={newTaskFundingSourceId}
                    onChange={(e) => setNewTaskFundingSourceId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  >
                    {activeCompanyFunds.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.fund_reference || f.id} — {f.source_name} ({t('admin.createTask.fundOptionAvail', { avail: formatMoney(Number(f.remaining_amount), f.currency || 'USD') })})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-xs text-amber-200">
                {t('admin.createTask.totalBudgetNotice', {
                  amount: formatMoney(
                    dollarsToCents(newTaskReward) * newTaskMaxSlots,
                    'USD'
                  ),
                })}
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateTaskModal(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md disabled:opacity-50"
                >
                  {t('admin.createTask.submitBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
