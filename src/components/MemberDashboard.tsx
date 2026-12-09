import React, { useState, useEffect, useMemo } from 'react';
import {
  User,
  Wallet,
  Task,
  TaskCategory,
  TaskAssignment,
  WalletTransaction,
  WalletBalanceSummary,
  WalletWithdrawalRequest,
  WalletWithdrawalEligibility,
  WalletDepositRequest,
  MembershipPlan,
  MembershipPayment,
} from '../types.ts';
import { api } from '../api.ts';
import { userHasPermission } from '../hooks/usePermissions.ts';
import {
  CheckCircle2,
  Clock,
  Calendar,
  ShieldAlert,
  Search,
  Filter,
  Bell,
  ChevronRight,
  Gift,
  MapPin,
  Briefcase,
  Sparkles,
  X,
  RotateCcw,
  Eye,
  Trash2,
  Store,
  ClipboardCheck,
  Smartphone,
  ShieldCheck,
  Languages,
  TrendingUp,
  Headphones,
  GraduationCap,
  Layers,
  Tag,
} from 'lucide-react';
import { ReferralDashboardSection } from './ReferralDashboardSection.tsx';
import { MemberWalletSection } from './MemberWalletSection.tsx';
import { MemberAnalyticsSection } from './analytics/MemberAnalyticsSection.tsx';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  MARKET_CONFIG,
  SupportedLanguage,
  centsToDollarsNumber,
  dollarsToCents,
  isOperationalCurrency,
} from '../config/market.ts';

interface MemberDashboardProps {
  user: User;
  wallet: Wallet | null;
  plans: MembershipPlan[];
  pesapalEnabled?: boolean;
  onRefreshUser: () => void;
  onOpenLegal: (topic: string) => void;
}

export const MemberDashboard: React.FC<MemberDashboardProps> = ({
  user,
  wallet,
  plans,
  pesapalEnabled = false,
  onRefreshUser,
  onOpenLegal,
}) => {
  const { t, language, setLanguage, formatMoney, formatDate, formatDateTime, tStatus, tTxType } = useLanguage();
  const isFr = language === 'fr';
  const isLn = language === 'ln';

  const [activeTab, setActiveTab] = useState<
    'OVERVIEW' | 'TASKS' | 'ASSIGNMENTS' | 'LEDGER' | 'REFERRALS' | 'KYC' | 'MEMBERSHIP'
  >('OVERVIEW');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [categories, setCategories] = useState<TaskCategory[]>([]);
  const [assignments, setAssignments] = useState<TaskAssignment[]>([]);
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [walletSummary, setWalletSummary] = useState<WalletBalanceSummary | undefined>(undefined);
  const [withdrawalRequests, setWithdrawalRequests] = useState<WalletWithdrawalRequest[]>([]);
  const [depositRequests, setDepositRequests] = useState<WalletDepositRequest[]>([]);
  const [withdrawalEligibility, setWithdrawalEligibility] = useState<WalletWithdrawalEligibility | undefined>(undefined);
  const [membershipPayments, setMembershipPayments] = useState<MembershipPayment[]>([]);
  const [payoutSchedule, setPayoutSchedule] = useState<any>(null);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [availableLocations, setAvailableLocations] = useState<string[]>([]);
  const [pagination, setPagination] = useState<{ page: number; limit: number; total: number; totalPages: number }>({
    page: 1,
    limit: 30,
    total: 0,
    totalPages: 1,
  });

  // Marketplace Filters
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [workModeFilter, setWorkModeFilter] = useState<string>('ALL');
  const [difficultyFilter, setDifficultyFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [locationFilter, setLocationFilter] = useState<string>('ALL');
  const [minRewardFilter, setMinRewardFilter] = useState<string>('');
  const [maxRewardFilter, setMaxRewardFilter] = useState<string>('');
  const [sortFilter, setSortFilter] = useState<string>('newest');
  const [page, setPage] = useState<number>(1);

  const [loading, setLoading] = useState(false);
  const [analyticsRefreshKey, setAnalyticsRefreshKey] = useState(0);
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Task detail drawer/modal
  const [detailTask, setDetailTask] = useState<Task | null>(null);

  // Submit modal state
  const [submitModalAssignment, setSubmitModalAssignment] = useState<TaskAssignment | null>(null);
  const [submissionText, setSubmissionText] = useState('');
  const [evidenceUrl, setEvidenceUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Dispute modal state
  const [disputeSubmissionId, setDisputeSubmissionId] = useState<string | null>(null);
  const [disputeReason, setDisputeReason] = useState('');
  const [disputing, setDisputing] = useState(false);

  // Subscribe state
  const [subscribing, setSubscribing] = useState(false);
  const [subscribingTarget, setSubscribingTarget] = useState<string | null>(null);
  const subscribingLockRef = React.useRef(false);

  const walletCurrency = String(wallet?.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
  const isOperationalWallet = isOperationalCurrency(walletCurrency);
  const spendableWalletBalance = Number(wallet?.available_balance || 0);
  const promoWalletBalance = Number(wallet?.promotional_balance || 0);
  const isWalletFrozen = String(wallet?.status || 'ACTIVE').toUpperCase() === 'FROZEN';

  useEffect(() => {
    loadDashboardData();
  }, [
    selectedCategory,
    searchQuery,
    workModeFilter,
    difficultyFilter,
    statusFilter,
    locationFilter,
    minRewardFilter,
    maxRewardFilter,
    sortFilter,
    page,
    language,
  ]);

  const loadDashboardData = async () => {
    setLoading(true);
    try {
      const minRewardCents =
        minRewardFilter !== '' && Number.isFinite(Number(minRewardFilter))
          ? String(dollarsToCents(minRewardFilter))
          : undefined;
      const maxRewardCents =
        maxRewardFilter !== '' && Number.isFinite(Number(maxRewardFilter))
          ? String(dollarsToCents(maxRewardFilter))
          : undefined;

      const [tRes, cRes, aRes, wRes, pRes, nRes] = await Promise.all([
        api.getTasks({
          category: selectedCategory || undefined,
          search: searchQuery || undefined,
          workMode: workModeFilter !== 'ALL' ? workModeFilter : undefined,
          difficulty: difficultyFilter !== 'ALL' ? difficultyFilter : undefined,
          status: statusFilter !== 'ALL' ? statusFilter : undefined,
          location: locationFilter !== 'ALL' ? locationFilter : undefined,
          minReward: minRewardCents,
          maxReward: maxRewardCents,
          sort: sortFilter,
          page,
          limit: 12,
        }),
        api.getCategories(),
        api.getMyAssignments(),
        api.getWalletSummary(),
        api.getPayoutSchedule(),
        api.getNotifications(),
      ]);

      setTasks(tRes.tasks || []);
      if (tRes.pagination) setPagination(tRes.pagination);
      if (tRes.filtersMeta?.locations) {
        setAvailableLocations((prev) =>
          Array.from(new Set([...prev, ...(tRes.filtersMeta?.locations || [])])).sort()
        );
      }
      setCategories(cRes.categories || []);
      setAssignments(aRes.assignments || []);
      setTransactions(wRes.transactions || []);
      setWalletSummary(wRes.summary);
      setWithdrawalRequests(wRes.withdrawalRequests || []);
      setDepositRequests(wRes.depositRequests || []);
      setWithdrawalEligibility(wRes.withdrawalEligibility);
      setMembershipPayments(wRes.membershipPayments || []);
      setPayoutSchedule(pRes);
      setNotifications(nRes.notifications || []);
    } catch (err: any) {
      console.error('Failed to load dashboard:', err);
    } finally {
      setLoading(false);
      setAnalyticsRefreshKey((k) => k + 1);
    }
  };

  const resetMarketplaceFilters = () => {
    setSelectedCategory('');
    setSearchQuery('');
    setWorkModeFilter('ALL');
    setDifficultyFilter('ALL');
    setStatusFilter('ALL');
    setLocationFilter('ALL');
    setMinRewardFilter('');
    setMaxRewardFilter('');
    setSortFilter('newest');
    setPage(1);
  };

  const handleAssignTask = async (taskId: string) => {
    setMessage(null);
    try {
      const res = await api.assignTask(taskId);
      setMessage({ type: 'success', text: res.message || t('member.assignOk') });
      setDetailTask(null);
      await loadDashboardData();
      setActiveTab('ASSIGNMENTS');
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || t('member.errorAccept') });
    }
  };

  const handleCancelAssignment = async (assignmentId: string) => {
    setMessage(null);
    try {
      const res = await api.cancelAssignment(assignmentId);
      setMessage({ type: 'info', text: res.message || t('member.cancelOk') });
      await loadDashboardData();
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || t('member.errorCancelAssign') });
    }
  };

  const openSubmitDialog = (asg: TaskAssignment) => {
    setSubmitModalAssignment(asg);
    setSubmissionText(asg.submission_text || '');
    setEvidenceUrl(asg.evidence_url || '');
  };

  const handleSubmitWork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submitModalAssignment) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const res = await api.submitAssignment(submitModalAssignment.id, {
        submissionText,
        evidenceUrl: evidenceUrl || undefined,
        evidenceFileName: evidenceUrl ? 'submission_evidence.jpg' : undefined,
      });
      setMessage({ type: 'success', text: res.message || t('member.submitOk') });
      setSubmitModalAssignment(null);
      setSubmissionText('');
      setEvidenceUrl('');
      await loadDashboardData();
      onRefreshUser();
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || t('member.errorSubmit') });
    } finally {
      setSubmitting(false);
    }
  };

  const handleFileDispute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disputeSubmissionId) return;
    setDisputing(true);
    setMessage(null);
    try {
      const res = await api.createDispute(disputeSubmissionId, disputeReason);
      setMessage({ type: 'success', text: res.message || t('member.disputeOk') });
      setDisputeSubmissionId(null);
      setDisputeReason('');
      await loadDashboardData();
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || t('member.errorDispute') });
    } finally {
      setDisputing(false);
    }
  };

  const handleSubscribe = async (planId: string, paymentMethod: 'CARD' | 'WALLET' = 'CARD') => {
    if (paymentMethod === 'CARD' && !pesapalEnabled) {
      setMessage({ type: 'error', text: t('member.plans.pesapalUnavailableDesc') });
      return;
    }
    if (subscribingLockRef.current) return;
    subscribingLockRef.current = true;
    setSubscribing(true);
    setSubscribingTarget(`${planId}:${paymentMethod}`);
    setMessage(null);
    const idempotencyKey =
      paymentMethod === 'WALLET'
        ? `wchk-${planId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : undefined;
    try {
      const res = await api.subscribe(
        planId,
        paymentMethod,
        paymentMethod === 'WALLET' ? { currency: walletCurrency, idempotencyKey } : undefined
      );
      if (paymentMethod === 'WALLET') {
        setMessage({
          type: 'success',
          text: t('member.plans.walletActivatedMsg', {
            plan: res.planName,
            amount: formatMoney(Number(res.amount || 0), String(res.currency || walletCurrency)),
          }),
        });
        await onRefreshUser();
        await loadDashboardData();
        setAnalyticsRefreshKey((k) => k + 1);
        return;
      }
      if (res.redirectUrl && res.redirectUrl.startsWith('http')) {
        setMessage({
          type: 'success',
          text: t('member.plans.cardRedirectMsg', { ref: res.transactionReference }),
        });
        window.location.href = res.redirectUrl;
        return;
      }
      setMessage({
        type: 'success',
        text: t('member.plans.cardInitiatedMsg', {
          plan: res.planName,
          ref: res.transactionReference,
        }),
      });
      onRefreshUser();
      loadDashboardData();
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      subscribingLockRef.current = false;
      setSubscribing(false);
      setSubscribingTarget(null);
    }
  };

  const handleCancelAutoRenew = async () => {
    try {
      const res = await api.cancelSubscription();
      setMessage({ type: 'success', text: res.message });
      onRefreshUser();
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message });
    }
  };

  const minPayout =
    withdrawalEligibility?.minimumWithdrawalUsdCents ??
    payoutSchedule?.minimumPayoutUsdCents ??
    MARKET_CONFIG.minimumPayoutUsdCents;
  const availableBal = wallet?.available_balance || 0;
  const progressPercent = isOperationalWallet
    ? Math.min(100, Math.round((availableBal / Math.max(1, minPayout)) * 100))
    : 0;

  const greetingWord = isFr ? 'Bonjour' : isLn ? 'Mbote' : 'Welcome';

  const getWorkModeLabel = (mode?: string | null) => {
    const norm = String(mode || 'FIELD').toUpperCase();
    return t(`market.workMode.${norm}`);
  };

  const getDifficultyLabel = (diff?: string | null) => {
    const norm = String(diff || 'MEDIUM').toUpperCase();
    return t(`market.difficulty.${norm}`);
  };

  const renderCategoryIcon = (cat: TaskCategory) => {
    const key = `${cat.icon || ''} ${cat.code || ''}`.toLowerCase();
    const cls = 'w-4 h-4 shrink-0';
    if (key.includes('retail') || key.includes('store') || key.includes('commerce')) return <Store className={cls} />;
    if (key.includes('field') || key.includes('audit') || key.includes('survey')) return <ClipboardCheck className={cls} />;
    if (key.includes('digital') || key.includes('app') || key.includes('ux')) return <Smartphone className={cls} />;
    if (key.includes('verif') || key.includes('data') || key.includes('kyc')) return <ShieldCheck className={cls} />;
    if (key.includes('translat') || key.includes('lingala') || key.includes('lang')) return <Languages className={cls} />;
    if (key.includes('market') || key.includes('growth') || key.includes('trend')) return <TrendingUp className={cls} />;
    if (key.includes('support') || key.includes('mystery') || key.includes('customer')) return <Headphones className={cls} />;
    if (key.includes('train') || key.includes('edu') || key.includes('ai')) return <GraduationCap className={cls} />;
    if (key.includes('price') || key.includes('tag')) return <Tag className={cls} />;
    return <Layers className={cls} />;
  };

  const getWorkModeBadgeLabel = (mode?: string | null) => {
    const norm = String(mode || 'FIELD').toUpperCase();
    if (norm === 'REMOTE') return t('market.remoteTag');
    if (norm === 'HYBRID') return t('market.hybridTag');
    return t('market.kinshasaFieldTag');
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">
      {/* 1. MEMBER GREETING & MARKET CONTEXT */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-6 rounded-2xl bg-[#101827] border border-slate-800">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl sm:text-2xl font-bold text-white font-display">
              {greetingWord}, {user.profile?.first_name || t('member.defaultFirstName')}!
            </h1>
            {user.subscription ? (
              <span className="text-xs font-semibold px-2.5 py-0.5 rounded-md bg-amber-500/10 text-amber-300 border border-amber-500/30">
                {user.subscription.plan_name}
              </span>
            ) : (
              <span className="text-xs font-semibold px-2.5 py-0.5 rounded-md bg-slate-800 text-slate-300 border border-slate-700">
                {t('member.explorerBadge')}
              </span>
            )}
            {user.kyc?.status === 'VERIFIED' && (
              <span className="text-xs font-medium text-emerald-400 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{t('status.VERIFIED')} KYC</span>
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400">
            {user.profile?.city || MARKET_CONFIG.launchCity} ·{' '}
            <span className="font-mono text-slate-200">
              {user.phoneNumber || user.profile?.payout_phone || '+243 —'}
            </span>{' '}
            · {t('member.ledgerCurrencyLabel')} <span className="font-mono text-amber-300">{walletCurrency}</span>
            {user.profile?.experience_level && (
              <>
                {' · '}
                <span className="font-mono text-sky-300">{user.profile.experience_level}</span>
              </>
            )}
            {user.profile?.membership_tier_label && (
              <>
                {' · '}
                <span className="text-amber-300">{user.profile.membership_tier_label}</span>
              </>
            )}
          </p>
          {(user.profile?.skills?.length || user.profile?.languages?.length) ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400 pt-1">
              {user.profile?.languages && user.profile.languages.length > 0 && (
                <span>
                  <strong className="text-slate-300">{t('member.langNamesLabel')}</strong> {user.profile.languages.join(', ')}
                </span>
              )}
              {user.profile?.skills && user.profile.skills.length > 0 && (
                <span>
                  <strong className="text-slate-300">{t('member.skillsLabel')}</strong> {user.profile.skills.join(' · ')}
                </span>
              )}
            </div>
          ) : null}
          {user.profile?.experience_summary && (
            <p className="text-[11px] text-slate-400 italic">{user.profile.experience_summary}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setActiveTab('TASKS')}
            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all shrink-0"
          >
            {t('market.title')} ({pagination.total || tasks.length})
          </button>
          {!user.subscription && (
            <button
              onClick={() => setActiveTab('MEMBERSHIP')}
              className="px-4 py-2 text-xs font-semibold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl transition-all shrink-0"
            >
              {t('member.activatePlanShort')}
            </button>
          )}
        </div>
      </div>

      {message && (
        <div
          className={`p-4 rounded-xl text-xs flex items-center justify-between gap-3 ${
            message.type === 'success'
              ? 'bg-emerald-950/60 border border-emerald-800 text-emerald-200'
              : message.type === 'info'
              ? 'bg-amber-950/60 border border-amber-800 text-amber-200'
              : 'bg-red-950/60 border border-red-800 text-red-200'
          }`}
        >
          <span>{message.text}</span>
          <button onClick={() => setMessage(null)} className="text-xs opacity-75 hover:opacity-100 font-bold">
            ✕
          </button>
        </div>
      )}

      {/* 2. WALLET SUMMARY */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 p-6 rounded-2xl bg-gradient-to-br from-[#121b2d] to-[#0c121e] border border-amber-500/30 shadow-lg flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between text-xs text-amber-400 font-semibold uppercase tracking-wider mb-2">
              <span className="flex items-center gap-1.5">
                <Calendar className="w-4 h-4" />
                <span>{t('wallet.title')} ({walletCurrency})</span>
              </span>
              <span className="font-mono">{payoutSchedule?.nextPayoutDate || t('member.fridayDefault')}</span>
            </div>

            <div className="space-y-1">
              <div className="text-2xl sm:text-3xl font-extrabold text-white font-mono tabular-nums">
                {formatMoney(availableBal, walletCurrency)}
              </div>
              <div className="text-xs text-slate-400">
                {wallet?.status === 'FROZEN'
                  ? t('member.walletFrozenShort', { reason: wallet.freeze_reason || t('wallet.frozenDefaultReason') })
                  : !isOperationalWallet
                    ? t('wallet.legacyReadOnlyShort', { currency: walletCurrency })
                    : t('member.walletAvailableIso')}
              </div>
            </div>
          </div>

          <div className="space-y-2 pt-2 border-t border-slate-800">
            <div className="flex items-center justify-between text-xs text-slate-300">
              <span>{t('wallet.minimumWithdraw')}</span>
              <span className="font-mono text-slate-200 font-medium">
                {isOperationalWallet
                  ? `${formatMoney(availableBal, 'USD')} / ${formatMoney(minPayout, 'USD')}`
                  : `${formatMoney(minPayout, 'USD')} (${walletCurrency})`}
              </span>
            </div>
            <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-[#e7c985] to-[#d6b36a] transition-all duration-500"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>
        </div>

        {/* Financial Breakdown Grid */}
        <div className="lg:col-span-7 grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400 font-medium">{t('wallet.pending')}</div>
            <div className="text-lg font-bold text-amber-300 font-mono tabular-nums">
              {formatMoney(wallet?.pending_balance || 0, walletCurrency)}
            </div>
            <div className="text-[10px] text-slate-400">{t('member.kpiPendingQaReal')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400 font-medium">{t('wallet.reserved')}</div>
            <div className="text-lg font-bold text-sky-400 font-mono tabular-nums">
              {formatMoney(wallet?.reserved_payout_balance || 0, walletCurrency)}
            </div>
            <div className="text-[10px] text-slate-400">{t('member.kpiReservedTreasury')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400 font-medium">{t('wallet.paid')}</div>
            <div className="text-lg font-bold text-emerald-400 font-mono tabular-nums">
              {formatMoney(wallet?.total_paid_earnings || 0, walletCurrency)}
            </div>
            <div className="text-[10px] text-slate-400">{t('member.kpiPaidReal')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-amber-500/20 space-y-1">
            <div className="text-[11px] text-amber-300 font-medium flex items-center gap-1">
              <Sparkles className="w-3 h-3" />
              <span>{t('wallet.card.totalEarned')}</span>
            </div>
            <div className="text-lg font-bold text-white font-mono tabular-nums">
              {formatMoney(walletSummary?.totalEarningsToDate ?? 0, walletCurrency)}
            </div>
            <div className="text-[10px] text-slate-400">{walletCurrency}</div>
          </div>
        </div>
      </div>

      {/* 3. DASHBOARD TAB NAVIGATION (Permission-Gated) */}
      <div className="flex items-center gap-2 border-b border-slate-800 text-xs overflow-x-auto pb-1">
        {(
          [
            ['OVERVIEW', t('member.tab.OVERVIEW'), 'member.dashboard'],
            ['TASKS', `${t('market.title')} (${pagination.total || tasks.length})`, 'member.tasks'],
            ['ASSIGNMENTS', `${t('market.myAssignments')} (${assignments.length})`, 'member.tasks'],
            ['LEDGER', t('wallet.title'), 'member.wallet'],
            ['REFERRALS', t('member.tab.REFERRALS'), 'member.referrals'],
            ['KYC', t('member.tab.PROFILE'), 'member.kyc'],
            ['MEMBERSHIP', t('nav.pricing'), 'member.membership'],
          ] as const
        )
          .filter(([, , reqPerm]) =>
            Array.isArray(user.permissions) && user.permissions.length > 0
              ? userHasPermission(user, reqPerm)
              : true
          )
          .map(([key, label]) => (
            <button
              key={key}
              onClick={() => setActiveTab(key)}
              className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
                activeTab === key
                  ? 'bg-slate-800 text-amber-400 shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {key === 'REFERRALS' && <Gift className="w-3.5 h-3.5" />}
              <span>{label}</span>
            </button>
          ))}
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === 'OVERVIEW' && (
        <div className="space-y-8">
          <MemberAnalyticsSection refreshTrigger={analyticsRefreshKey} />

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
            <div className="lg:col-span-8 space-y-6">
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white font-display">{t('market.myAssignments')}</h3>
                  <button
                    onClick={() => setActiveTab('TASKS')}
                    className="text-xs font-semibold text-amber-400 hover:text-amber-300 flex items-center gap-1"
                  >
                    <span>{t('landing.ctaExplore')}</span>
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>

                {assignments.filter((a) => ['IN_PROGRESS', 'ASSIGNED'].includes(a.status)).length === 0 ? (
                  <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 text-xs text-slate-400 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <span>{t('member.noActiveQueue')}</span>
                    <button
                      onClick={() => setActiveTab('TASKS')}
                      className="px-3.5 py-2 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/30 font-semibold whitespace-nowrap"
                    >
                      {t('market.title')}
                    </button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {assignments
                      .filter((a) => ['IN_PROGRESS', 'ASSIGNED'].includes(a.status))
                      .map((asg) => (
                        <div
                          key={asg.id}
                          className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
                        >
                          <div>
                            <div className="flex items-center gap-2 text-[11px]">
                              <span className="text-amber-400 font-semibold">{asg.category_name}</span>
                              {asg.location_city && <span className="text-slate-400">· {asg.location_city}</span>}
                            </div>
                            <h4 className="text-xs font-bold text-white mt-0.5">{asg.title}</h4>
                            <div className="text-[11px] text-slate-400 flex items-center gap-2 mt-1">
                              <span className="font-mono text-amber-300">
                                {formatMoney(asg.reward_amount, asg.currency || 'USD')}
                              </span>
                              <span>·</span>
                              <span className="flex items-center gap-1 text-slate-400">
                                <Clock className="w-3 h-3" />
                                <span>{formatDate(asg.deadline_at)}</span>
                              </span>
                            </div>
                          </div>
                          <button
                            onClick={() => openSubmitDialog(asg)}
                            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-lg shadow-sm hover:from-[#d6b36a] transition-all whitespace-nowrap"
                          >
                            {asg.submission_status === 'REVISION_REQUESTED'
                              ? t('market.resubmitWork')
                              : t('market.submitWork')}
                          </button>
                        </div>
                      ))}
                  </div>
                )}
              </div>

              {/* Recent Real Ledger Activity */}
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white font-display">
                    {t('wallet.title')} — {walletCurrency}
                  </h3>
                  <button onClick={() => setActiveTab('LEDGER')} className="text-xs text-amber-400 hover:underline">
                    {t('member.viewFullLedger')}
                  </button>
                </div>

                {transactions.length === 0 ? (
                  <div className="text-xs text-slate-400 p-4 text-center">{t('member.noRealTxYet')}</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                          <th className="pb-2">{t('common.date')}</th>
                          <th className="pb-2">{t('wallet.table.type')}</th>
                          <th className="pb-2">{t('wallet.modal.description')}</th>
                          <th className="pb-2 text-right">{t('common.amount')}</th>
                          <th className="pb-2 text-right">{t('wallet.table.balanceAfter')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono">
                        {transactions.slice(0, 5).map((tx) => (
                          <tr key={tx.id} className="hover:bg-slate-900/40">
                            <td className="py-2.5 text-slate-400 text-[11px]">{formatDate(tx.created_at)}</td>
                            <td className="py-2.5 text-[10px] text-slate-300">{tTxType(tx.transaction_type)}</td>
                            <td className="py-2.5 text-slate-300 font-sans max-w-xs truncate">{tx.description}</td>
                            <td className="py-2.5 text-right font-semibold text-emerald-400">
                              {formatMoney(tx.amount, tx.currency || walletCurrency)}
                            </td>
                            <td className="py-2.5 text-right text-slate-400">
                              {formatMoney(tx.balance_after, tx.currency || walletCurrency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            {/* Sidebar Notifications */}
            <div className="lg:col-span-4 space-y-6">
              <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                <h3 className="text-sm font-bold text-white font-display flex items-center gap-1.5">
                  <Bell className="w-4 h-4 text-amber-400" />
                  <span>{t('member.notifs.title')}</span>
                </h3>
                {notifications.length === 0 ? (
                  <div className="text-xs text-slate-400 py-3">{t('member.notifs.empty')}</div>
                ) : (
                  <div className="space-y-2.5">
                    {notifications.slice(0, 5).map((n) => (
                      <div key={n.id} className="p-3 rounded-lg bg-slate-900/60 border border-slate-800/80 space-y-1">
                        <div className="text-xs font-semibold text-white">{n.title}</div>
                        <div className="text-[11px] text-slate-400 leading-snug">{n.message}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-5 rounded-2xl bg-amber-500/5 border border-amber-500/20 space-y-2.5 text-xs">
                <h4 className="font-bold text-amber-300 flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4" />
                  <span>{t('member.verificationPolicyTitle')}</span>
                </h4>
                <p className="text-slate-300 leading-relaxed text-[11px]">{t('legal.noticeBanner')}</p>
                <button
                  onClick={() => onOpenLegal('REGULATORY')}
                  className="text-[11px] text-amber-400 hover:underline pt-1 block"
                >
                  {t('footer.compliance')} →
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: INTERACTIVE KINSHASA / DRC TASK MARKETPLACE */}
      {activeTab === 'TASKS' && (
        <div className="space-y-6">
          {/* Category Summary Cards with Live Open/Active Counts & Work Mode */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                <Filter className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('market.allCategories')} ({categories.length})</span>
              </div>
              {selectedCategory && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedCategory('');
                    setPage(1);
                  }}
                  className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30 transition-colors"
                >
                  {t('market.allCategories')} ✕
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
              {categories.map((cat) => {
                const active = selectedCategory === cat.id || selectedCategory === cat.code;
                const openCount = Number(cat.available_count ?? cat.total_count ?? 0);
                const activeCount = Number(cat.active_count ?? 0);
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => {
                      setSelectedCategory(active ? '' : cat.id);
                      setPage(1);
                    }}
                    className={`p-3 rounded-xl border text-left transition-all flex flex-col justify-between gap-2 ${
                      active
                        ? 'bg-amber-500/15 border-amber-400/60 shadow-sm'
                        : 'bg-[#101827] border-slate-800 hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className={active ? 'text-amber-300' : 'text-amber-400/90'}>
                        {renderCategoryIcon(cat)}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300 font-medium">
                        {getWorkModeBadgeLabel(cat.primary_work_mode)}
                      </span>
                    </div>
                    <div>
                      <div className={`text-xs font-bold leading-snug ${active ? 'text-amber-200' : 'text-white'}`}>
                        {cat.name}
                      </div>
                      {language === 'en' && cat.translationMissing && (
                        <span
                          title={t('common.translationMissingEn')}
                          className="inline-block mt-1 px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[9px] text-amber-200 font-semibold"
                        >
                          {t('common.translationUnavailableBadge')}
                        </span>
                      )}
                      {cat.description && (
                        <div className="text-[10px] text-slate-400 line-clamp-2 mt-0.5 leading-snug">
                          {cat.description}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono pt-1 border-t border-slate-800/80">
                      <span className="text-emerald-300">
                        {openCount} {t('market.openCount')}
                      </span>
                      <span className="text-sky-300">
                        {activeCount} {t('market.activeCount')}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Multi-Criteria Filter Bar */}
          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <div className="relative md:col-span-6">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder={t('market.searchPlaceholder')}
                  className="w-full pl-9 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="md:col-span-3">
                <select
                  value={workModeFilter}
                  onChange={(e) => {
                    setWorkModeFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 text-xs text-slate-200 py-2 px-2.5 rounded-lg"
                >
                  <option value="ALL">{t('market.allWorkModes')}</option>
                  <option value="FIELD">{t('market.workMode.FIELD')}</option>
                  <option value="REMOTE">{t('market.workMode.REMOTE')}</option>
                  <option value="HYBRID">{t('market.workMode.HYBRID')}</option>
                </select>
              </div>

              <div className="md:col-span-3">
                <select
                  value={difficultyFilter}
                  onChange={(e) => {
                    setDifficultyFilter(e.target.value);
                    setPage(1);
                  }}
                  className="w-full bg-slate-900 border border-slate-700 text-xs text-slate-200 py-2 px-2.5 rounded-lg"
                >
                  <option value="ALL">{t('market.allDifficulties')}</option>
                  <option value="EASY">{t('market.difficulty.EASY')}</option>
                  <option value="MEDIUM">{t('market.difficulty.MEDIUM')}</option>
                  <option value="HARD">{t('market.difficulty.HARD')}</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-6 gap-3 text-xs">
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
                className="bg-slate-900 border border-slate-700 text-slate-200 py-2 px-2.5 rounded-lg"
              >
                <option value="ALL">{t('market.allStatuses')}</option>
                <option value="AVAILABLE">{t('market.status.AVAILABLE')}</option>
                <option value="PUBLISHED">{t('market.status.PUBLISHED')}</option>
                <option value="IN_PROGRESS">{t('market.status.IN_PROGRESS')}</option>
              </select>

              <select
                value={locationFilter}
                onChange={(e) => {
                  setLocationFilter(e.target.value);
                  setPage(1);
                }}
                className="bg-slate-900 border border-slate-700 text-slate-200 py-2 px-2.5 rounded-lg"
              >
                <option value="ALL">{t('market.allCities')}</option>
                {availableLocations.map((loc) => (
                  <option key={loc} value={loc}>
                    {loc}
                  </option>
                ))}
              </select>

              <input
                type="number"
                min={0}
                step="0.01"
                value={minRewardFilter}
                onChange={(e) => {
                  setMinRewardFilter(e.target.value);
                  setPage(1);
                }}
                placeholder={t('member.minRewardPlaceholder', { currency: 'USD' })}
                className="bg-slate-900 border border-slate-700 text-slate-200 py-2 px-2.5 rounded-lg font-mono"
              />

              <input
                type="number"
                min={0}
                step="0.01"
                value={maxRewardFilter}
                onChange={(e) => {
                  setMaxRewardFilter(e.target.value);
                  setPage(1);
                }}
                placeholder={t('member.maxRewardPlaceholder', { currency: 'USD' })}
                className="bg-slate-900 border border-slate-700 text-slate-200 py-2 px-2.5 rounded-lg font-mono"
              />

              <select
                value={sortFilter}
                onChange={(e) => {
                  setSortFilter(e.target.value);
                  setPage(1);
                }}
                className="bg-slate-900 border border-slate-700 text-slate-200 py-2 px-2.5 rounded-lg"
              >
                <option value="newest">{t('member.sort.newest')}</option>
                <option value="reward_desc">{t('member.sort.rewardDesc')}</option>
                <option value="reward_asc">{t('member.sort.rewardAsc')}</option>
                <option value="fastest">{t('member.sort.fastest')}</option>
              </select>

              <button
                type="button"
                onClick={resetMarketplaceFilters}
                className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold flex items-center justify-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t('market.resetFilters')}</span>
              </button>
            </div>
          </div>

          {/* Tasks Grid */}
          {loading ? (
            <div className="p-12 text-center rounded-2xl bg-[#101827] border border-slate-800 text-xs text-slate-400">
              {t('member.loadingTasks')}
            </div>
          ) : tasks.length === 0 ? (
            <div className="p-12 text-center rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
              <p className="text-sm text-slate-300 font-semibold">{t('market.noTasksFound')}</p>
              <button
                onClick={resetMarketplaceFilters}
                className="px-4 py-2 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/30 text-xs font-semibold"
              >
                {t('market.resetFilters')}
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {tasks.map((task) => {
                const slotsLeft = Math.max(
                  0,
                  Number(task.max_assignments) -
                    (Number(task.active_assignments_count || 0) + Number(task.completed_assignments_count || 0))
                );
                return (
                  <div
                    key={task.id}
                    className="rounded-2xl p-6 flex flex-col justify-between space-y-4 transition-all border bg-[#101827] border-amber-500/30 hover:border-amber-400/60"
                  >
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-semibold text-amber-400 truncate">{task.category_name}</span>
                        <span className="px-2 py-0.5 rounded font-semibold shrink-0 border bg-emerald-500/15 text-emerald-300 border-emerald-500/30">
                          {t('market.badgeLive')}
                        </span>
                      </div>

                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-base font-bold text-white font-display leading-snug">{task.title}</h3>
                        {language === 'en' && task.translationMissing && (
                          <span
                            title={t('common.translationMissingEn')}
                            className="shrink-0 px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-200 font-semibold"
                          >
                            {t('common.translationUnavailableBadge')}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                        {task.location_city && (
                          <span className="flex items-center gap-1 text-slate-300">
                            <MapPin className="w-3 h-3 text-amber-400" />
                            <span>{task.location_city}</span>
                          </span>
                        )}
                        <span>·</span>
                        <span className="flex items-center gap-1">
                          <Briefcase className="w-3 h-3 text-slate-400" />
                          <span>{getWorkModeLabel(task.work_mode)}</span>
                        </span>
                        <span>·</span>
                        <span>{getDifficultyLabel(task.difficulty)}</span>
                        <span>·</span>
                        <span className="font-mono">{task.estimated_minutes} min</span>
                      </div>

                      <p className="text-xs text-slate-400 leading-relaxed line-clamp-3">{task.description}</p>

                      <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 text-[11px] text-slate-300 space-y-1">
                        <div className="text-[10px] text-slate-400 font-medium uppercase tracking-wider">
                          {t('market.deliverables')}
                        </div>
                        <div className="line-clamp-2">{task.deliverable_summary || task.evidence_requirements}</div>
                      </div>
                    </div>

                    <div className="pt-4 border-t border-slate-800 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-xl font-bold text-white font-mono tabular-nums">
                            {formatMoney(task.reward_amount, task.currency || 'USD')}
                          </div>
                          <div className="text-[10px] text-slate-400">{t('market.realReward')}</div>
                        </div>
                        <span className="text-[11px] text-slate-400 font-mono">
                          {t('member.spotsRemaining', { count: slotsLeft })}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setDetailTask(task)}
                          className="px-3 py-2.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 flex items-center gap-1.5"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>{t('market.viewDetails')}</span>
                        </button>

                        {task.isAssignedToUser ? (
                          <button
                            onClick={() => setActiveTab('ASSIGNMENTS')}
                            className="flex-1 py-2.5 rounded-xl text-xs font-semibold bg-emerald-950/80 border border-emerald-700 text-emerald-300"
                          >
                            ✓ {t('member.inQueue')}
                          </button>
                        ) : user.subscription ? (
                          <button
                            onClick={() => handleAssignTask(task.id)}
                            disabled={!task.canAccept}
                            className="flex-1 py-2.5 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] transition-all shadow-md disabled:opacity-50"
                          >
                            {t('market.acceptTask')}
                          </button>
                        ) : (
                          <button
                            onClick={() => setActiveTab('MEMBERSHIP')}
                            className="flex-1 py-2.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-amber-300 border border-amber-500/30"
                          >
                            {t('member.membershipRequired')}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {pagination.totalPages > 1 && (
            <div className="flex items-center justify-between pt-2 text-xs text-slate-400">
              <span>
                {t('common.pageOf', {
                  page: pagination.page,
                  totalPages: pagination.totalPages,
                  total: pagination.total,
                })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  disabled={pagination.page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 disabled:opacity-40"
                >
                  ←
                </button>
                <button
                  disabled={pagination.page >= pagination.totalPages}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 disabled:opacity-40"
                >
                  →
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MY ASSIGNMENTS */}
      {activeTab === 'ASSIGNMENTS' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-base font-bold text-white font-display">{t('market.myAssignments')}</h2>
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
              <span>
                {t('member.queueCountersReal')}{' '}
                <strong className="text-amber-300">
                  {assignments.filter((a) => ['IN_PROGRESS', 'ASSIGNED'].includes(a.status)).length}
                </strong>{' '}
                / {user.subscription?.max_concurrent_assignments || 0}
              </span>
            </div>
          </div>

          {assignments.length === 0 ? (
            <div className="p-12 text-center rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
              <p className="text-sm font-semibold text-slate-300">{t('member.noQueueYet')}</p>
              <button
                onClick={() => setActiveTab('TASKS')}
                className="px-4 py-2 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] rounded-lg shadow-sm"
              >
                {t('market.title')}
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {assignments.map((asg) => {
                const canWork = asg.status === 'IN_PROGRESS' || asg.status === 'ASSIGNED';
                const isRevisionRequested = asg.submission_status === 'REVISION_REQUESTED';

                return (
                  <div key={asg.id} className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <span className="text-amber-400 font-semibold">{asg.category_name}</span>
                          <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-semibold">
                            {t('market.badgeLive')}
                          </span>
                          {asg.location_city && <span className="text-slate-400">· {asg.location_city}</span>}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 mt-1">
                          <h3 className="text-base font-bold text-white font-display">{asg.title}</h3>
                          {language === 'en' && asg.translationMissing && (
                            <span
                              title={t('common.translationMissingEn')}
                              className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-200 font-semibold"
                            >
                              {t('common.translationUnavailableBadge')}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <div className="text-right font-mono">
                          <div className="text-base font-bold text-white tabular-nums">
                            {formatMoney(asg.reward_amount, asg.currency || 'USD')}
                          </div>
                          <div className="text-[10px] text-slate-400">{t('market.realReward')}</div>
                        </div>

                        <span
                          className={`text-xs font-semibold px-2.5 py-1 rounded-md border ${
                            asg.status === 'COMPLETED'
                              ? 'bg-emerald-950/60 border-emerald-700 text-emerald-300'
                              : asg.status === 'SUBMITTED'
                              ? 'bg-amber-950/60 border-amber-700 text-amber-300'
                              : asg.status === 'CANCELLED'
                              ? 'bg-slate-800 border-slate-700 text-slate-400'
                              : asg.status === 'EXPIRED'
                              ? 'bg-red-950/60 border-red-800 text-red-300'
                              : 'bg-sky-950/60 border-sky-800 text-sky-300'
                          }`}
                        >
                          {tStatus(asg.submission_status || asg.status)}
                        </span>
                      </div>
                    </div>

                    <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 text-xs text-slate-300">
                      <span className="text-slate-400">{t('market.deliverables')}: </span>
                      {asg.deliverable_summary || asg.evidence_requirements}
                    </div>

                    {asg.review_verdict && (
                      <div
                        className={`p-4 rounded-xl text-xs space-y-2 border ${
                          asg.review_verdict === 'APPROVED'
                            ? 'bg-emerald-950/40 border-emerald-800 text-emerald-200'
                            : asg.review_verdict === 'REVISION_REQUESTED'
                            ? 'bg-amber-950/40 border-amber-800 text-amber-200'
                            : 'bg-red-950/40 border-red-800 text-red-200'
                        }`}
                      >
                        <div className="font-semibold flex items-center justify-between">
                          <span>{t('member.qaVerdict', { verdict: tStatus(asg.review_verdict) })}</span>
                          {asg.review_verdict === 'REJECTED' && asg.submission_id && (
                            <button
                              onClick={() => setDisputeSubmissionId(asg.submission_id!)}
                              className="px-2.5 py-1 text-[11px] bg-red-900/80 hover:bg-red-800 text-white rounded font-medium"
                            >
                              {t('member.subs.lodgeAppealBtn')}
                            </button>
                          )}
                        </div>
                        {asg.review_feedback && <p className="text-[11px] leading-relaxed">{asg.review_feedback}</p>}
                      </div>
                    )}

                    {canWork ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
                        <div className="text-xs text-slate-400 flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-amber-400" />
                          <span>
                            {t('market.deadline')}: {formatDateTime(asg.deadline_at)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleCancelAssignment(asg.id)}
                            className="px-3 py-2 text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-red-950/70 hover:text-red-200 border border-slate-700 rounded-lg flex items-center gap-1.5"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>{t('market.cancelAssignment')}</span>
                          </button>
                          <button
                            onClick={() => openSubmitDialog(asg)}
                            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-lg shadow-sm"
                          >
                            {isRevisionRequested ? t('market.resubmitWork') : t('market.submitWork')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400 pt-2 border-t border-slate-800 flex items-center justify-between">
                        <span>{formatDate(asg.assigned_at)}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: WALLET & SETTLEMENTS */}
      {activeTab === 'LEDGER' && (
        <div className="space-y-6">
          <MemberWalletSection
            wallet={wallet}
            summary={walletSummary}
            membershipPayments={membershipPayments}
            withdrawalRequests={withdrawalRequests}
            depositRequests={depositRequests}
            withdrawalEligibility={withdrawalEligibility}
            onRefreshParent={() => {
              loadDashboardData();
              onRefreshUser();
            }}
          />
        </div>
      )}

      {/* TAB 5: KYC & VERIFICATION */}
      {activeTab === 'KYC' && (
        <div className="max-w-2xl mx-auto p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-6">
          <div>
            <h2 className="text-base font-bold text-white font-display">{t('member.profile.title')}</h2>
            <p className="text-xs text-slate-400 mt-1">{t('legal.noticeBanner')}</p>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">{t('member.kyc.docTypeLabel')}</span>
              <strong className="text-white">{user.kyc?.document_type || 'CARTE_ELECTEUR / PASSEPORT_RDC'}</strong>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">{t('member.kyc.docNumberLabel')}</span>
              <strong className="text-white font-mono">
                {user.kyc?.document_number || user.profile?.national_id || t('member.kyc.pendingSubmit')}
              </strong>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-400">{t('member.kyc.contactLabel')}</span>
              <strong className="text-white font-mono">
                {user.phoneNumber || user.profile?.payout_phone || t('member.kyc.notProvided')}
              </strong>
            </div>
            <div className="flex items-center justify-between text-xs pt-2 border-t border-slate-800">
              <span className="text-slate-400">{t('member.kyc.statusLabel')}</span>
              <span
                className={`px-2 py-0.5 rounded text-[11px] font-semibold ${
                  user.kyc?.status === 'VERIFIED'
                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                    : 'bg-amber-950 text-amber-300 border border-amber-800'
                }`}
              >
                {tStatus(user.kyc?.status || 'PENDING')}
              </span>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <label htmlFor="member-pref-lang" className="block text-xs font-semibold text-white">
                {t('member.profile.languageLabel')}
              </label>
              <span className="text-[11px] text-slate-400">{t('member.profile.subtitle')}</span>
            </div>
            <select
              id="member-pref-lang"
              value={language}
              onChange={(e) => {
                setLanguage(e.target.value as SupportedLanguage);
                setMessage({ type: 'success', text: t('member.kyc.languageSuccess') });
              }}
              className="px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-white font-semibold focus:outline-none focus:border-amber-400"
            >
              <option value="fr">Français (FR)</option>
              <option value="en">English (EN)</option>
              <option value="ln">Lingála (LN)</option>
            </select>
          </div>

          <div className="text-[11px] text-slate-400 leading-relaxed">
            {t('member.kyc.supportLabel')}{' '}
            <span className="text-amber-300 font-mono">{MARKET_CONFIG.complianceEmail}</span>
          </div>
        </div>
      )}

      {/* TAB 6: MEMBERSHIP PLAN */}
      {activeTab === 'MEMBERSHIP' && (
        <div className="space-y-6">
          <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <div className="text-xs text-amber-400 font-semibold uppercase">{t('nav.pricing')}</div>
              <h2 className="text-xl font-bold text-white font-display mt-0.5">
                {user.subscription ? user.subscription.plan_name : t('member.plans.noneActive')}
              </h2>
              {user.subscription ? (
                <div className="text-xs text-slate-400 mt-1 flex items-center gap-3">
                  <span>
                    {t('member.plans.expiresOn')} {formatDate(user.subscription.expires_at)}
                  </span>
                  <span>·</span>
                  <span>{t('member.plans.capacityLine', { limit: user.subscription.max_concurrent_assignments })}</span>
                </div>
              ) : (
                <p className="text-xs text-slate-400 mt-1">{t('member.plans.upgradeRequiredNote')}</p>
              )}
            </div>

            {user.subscription && user.subscription.auto_renew === 1 && (
              <button
                onClick={handleCancelAutoRenew}
                className="px-4 py-2 text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors shrink-0"
              >
                {t('member.plans.cancelAutoRenewBtn')}
              </button>
            )}
          </div>

          <div className="p-4 rounded-xl bg-[#0e1523] border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">
                {t('member.plans.walletSectionTitle')}
              </div>
              <div className="text-xs text-slate-300 mt-0.5">
                {t('member.plans.spendableLabel')}{' '}
                <span className="font-mono font-bold text-emerald-400">
                  {formatMoney(spendableWalletBalance, walletCurrency)}
                </span>
                {promoWalletBalance > 0 && (
                  <span className="text-slate-400 ml-2">
                    · {t('member.plans.promoNonSpendable')}{' '}
                    <span className="font-mono text-amber-300">
                      {formatMoney(promoWalletBalance, walletCurrency)}
                    </span>
                  </span>
                )}
              </div>
              {!isOperationalWallet && (
                <div className="text-[11px] text-amber-300 mt-1">
                  {t('wallet.legacyReadOnlyShort', { currency: walletCurrency })}
                </div>
              )}
            </div>
            {isWalletFrozen && (
              <div className="text-xs font-semibold text-red-400">{t('member.plans.frozenBlocked')}</div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {plans.map((p) => {
              const isCurrent = user.subscription?.plan_code === p.code;
              const usdPriceCents = Number(p.price_usd || 0);
              const walletPriceApproved = isOperationalWallet && usdPriceCents > 0;
              const hasEnoughSpendable =
                walletPriceApproved && spendableWalletBalance >= usdPriceCents;
              const walletButtonDisabled =
                subscribing ||
                isWalletFrozen ||
                !walletPriceApproved ||
                !hasEnoughSpendable;

              return (
                <div
                  key={p.id}
                  className={`p-6 rounded-2xl flex flex-col justify-between border ${
                    isCurrent ? 'bg-[#121c2e] border-amber-500 shadow-md' : 'bg-[#101827] border-slate-800'
                  }`}
                >
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-base font-bold text-white font-display">{p.name}</h4>
                      <div className="flex items-center gap-1.5">
                        {language === 'en' && p.translationMissing && (
                          <span
                            title={t('common.translationMissingEn')}
                            className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-200 font-semibold"
                          >
                            {t('common.translationUnavailableBadge')}
                          </span>
                        )}
                        {isCurrent && (
                          <span className="text-[10px] bg-amber-400 text-amber-950 font-bold px-2 py-0.5 rounded">
                            {t('member.plans.activeBadge')}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="font-mono text-2xl font-bold text-white">
                      ${centsToDollarsNumber(usdPriceCents).toFixed(2)}{' '}
                      <span className="text-xs text-amber-400">USD / mo</span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 space-y-0.5">
                      <div>{t(pesapalEnabled ? 'member.plans.usdBilled' : 'member.plans.usdBilledOnly')}</div>
                      <div className="text-emerald-300 font-semibold">
                        {t('member.plans.walletLabel')} {formatMoney(usdPriceCents, 'USD')}
                      </div>
                    </div>
                    <p className="text-xs text-slate-400">{p.description}</p>
                    <ul className="text-xs text-slate-300 space-y-1.5 pt-2 border-t border-slate-800">
                      {p.features.map((f, i) => (
                        <li key={i} className="flex items-start gap-1.5">
                          <span className="text-amber-400">✓</span>
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="pt-4 border-t border-slate-800 mt-4 space-y-2">
                    {isCurrent ? (
                      <button
                        disabled
                        className="w-full py-2.5 text-xs font-semibold bg-slate-800 text-slate-400 rounded-xl cursor-default"
                      >
                        {t('member.plans.currentPlanBadge')}
                      </button>
                    ) : (
                      <>
                        <button
                          onClick={() => handleSubscribe(p.id, 'WALLET')}
                          disabled={walletButtonDisabled}
                          className="w-full py-2.5 text-xs font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 rounded-xl shadow-sm transition-all disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          {subscribingTarget === `${p.id}:WALLET`
                            ? t('member.plans.walletProcessing')
                            : isWalletFrozen
                              ? t('member.plans.walletFrozenBtn')
                              : !walletPriceApproved
                                ? t('member.plans.walletNoPrice', { currency: walletCurrency })
                                : !hasEnoughSpendable
                                  ? t('member.plans.payWalletNoBalance', {
                                      amount: formatMoney(usdPriceCents, 'USD'),
                                    })
                                  : t('member.plans.payWalletBtn', {
                                      amount: formatMoney(usdPriceCents, 'USD'),
                                    })}
                        </button>
                        {pesapalEnabled ? (
                          <button
                            onClick={() => handleSubscribe(p.id, 'CARD')}
                            disabled={subscribing}
                            className="w-full py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-sm transition-all disabled:opacity-50"
                          >
                            {subscribingTarget === `${p.id}:CARD`
                              ? t('member.plans.pesapalConnecting')
                              : t('member.plans.pesapalCardBtn', { name: p.name })}
                          </button>
                        ) : (
                          <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 text-[11px] text-slate-400 leading-snug">
                            <span className="font-semibold text-amber-300 block">
                              {t('member.plans.pesapalUnavailableTitle')}
                            </span>
                            {t('member.plans.pesapalUnavailableDesc')}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 7: REFERRALS */}
      {activeTab === 'REFERRALS' && <ReferralDashboardSection onBanner={setMessage} />}

      {/* MODAL: TASK DETAIL BRIEF DRAWER */}
      {detailTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-2xl max-h-[88vh] overflow-y-auto bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200">
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-amber-400 font-semibold">{detailTask.category_name}</span>
                </div>
                <h3 className="text-lg font-bold text-white font-display mt-1">{detailTask.title}</h3>
                {language === 'en' && detailTask.translationMissing && (
                  <div className="mt-1.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[11px] text-amber-200">
                    {t('common.translationMissingEn')}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400 mt-1">
                  {detailTask.location_city && <span>{detailTask.location_city}</span>}
                  <span>·</span>
                  <span>{getWorkModeLabel(detailTask.work_mode)}</span>
                  <span>·</span>
                  <span>{getDifficultyLabel(detailTask.difficulty)}</span>
                  <span>·</span>
                  <span className="font-mono">{t('member.estimatedMinutes', { minutes: detailTask.estimated_minutes })}</span>
                </div>
              </div>
              <button
                onClick={() => setDetailTask(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between">
              <div>
                <div className="text-[11px] text-slate-400">{t('market.realReward')}</div>
                <div className="text-2xl font-extrabold text-amber-300 font-mono">
                  {formatMoney(detailTask.reward_amount, detailTask.currency || 'USD')}
                </div>
              </div>
              <div className="text-right text-xs text-slate-400">
                <div>{detailTask.funding_source_name}</div>
                <div className="font-mono mt-0.5">
                  {t('market.deadline')}: {t('member.deadlineHours', { hours: detailTask.deadline_hours })}
                </div>
              </div>
            </div>

            <div className="space-y-3 text-xs leading-relaxed">
              <div>
                <h4 className="font-bold text-white mb-1">{t('market.instructions')}</h4>
                <pre className="whitespace-pre-wrap font-sans text-slate-300 bg-slate-900/60 p-3 rounded-xl border border-slate-800">
                  {detailTask.instructions}
                </pre>
              </div>
              <div>
                <h4 className="font-bold text-white mb-1">{t('market.deliverables')}</h4>
                <p className="text-slate-300">{detailTask.deliverable_summary || detailTask.evidence_requirements}</p>
              </div>
              {detailTask.submission_format && (
                <div>
                  <h4 className="font-bold text-white mb-1">{t('market.submissionFormat')}</h4>
                  <p className="text-slate-300">{detailTask.submission_format}</p>
                </div>
              )}
              {detailTask.review_criteria && (
                <div>
                  <h4 className="font-bold text-white mb-1">{t('market.reviewCriteria')}</h4>
                  <p className="text-slate-300">{detailTask.review_criteria}</p>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setDetailTask(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-xl"
              >
                {t('common.close')}
              </button>
              {!detailTask.isAssignedToUser && user.subscription && (
                <button
                  type="button"
                  disabled={!detailTask.canAccept}
                  onClick={() => handleAssignTask(detailTask.id)}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md disabled:opacity-50"
                >
                  {t('market.acceptTask')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MODAL: SUBMIT WORK */}
      {submitModalAssignment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-lg bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <div className="text-[11px] text-amber-400 font-semibold">
                  {submitModalAssignment.category_name}
                </div>
                <h3 className="text-base font-bold text-white font-display">{submitModalAssignment.title}</h3>
              </div>
              <button onClick={() => setSubmitModalAssignment(null)} className="text-slate-400 hover:text-white">
                ✕
              </button>
            </div>

            <form onSubmit={handleSubmitWork} className="space-y-4">
              {submitModalAssignment.review_feedback && (
                <div className="p-3 bg-amber-950/50 border border-amber-700/60 rounded-xl text-xs text-amber-200">
                  <strong>{t('member.qaFeedbackLabel')}</strong> {submitModalAssignment.review_feedback}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('market.deliverables')}</label>
                <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl text-xs text-amber-200/90 leading-relaxed">
                  {submitModalAssignment.evidence_requirements}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {t('member.submitModal.notesLabel')}
                </label>
                <textarea
                  required
                  rows={4}
                  value={submissionText}
                  onChange={(e) => setSubmissionText(e.target.value)}
                  placeholder={t('member.submitModal.notesPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {t('member.submitModal.proofUrlLabel')}
                </label>
                <input
                  type="url"
                  value={evidenceUrl}
                  onChange={(e) => setEvidenceUrl(e.target.value)}
                  placeholder={t('member.submitModal.proofPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setSubmitModalAssignment(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 rounded-xl transition-colors"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all disabled:opacity-50"
                >
                  {submitting ? '...' : t('member.submitModal.submitBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: DISPUTE */}
      {disputeSubmissionId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-md bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display">{t('member.disputeModal.title')}</h3>
              <button onClick={() => setDisputeSubmissionId(null)} className="text-slate-400 hover:text-white">
                ✕
              </button>
            </div>
            <form onSubmit={handleFileDispute} className="space-y-4">
              <textarea
                required
                rows={4}
                value={disputeReason}
                onChange={(e) => setDisputeReason(e.target.value)}
                placeholder={t('member.disputeModal.reasonPlaceholder')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
              />
              <div className="flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setDisputeSubmissionId(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 rounded-xl"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={disputing}
                  className="px-5 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded-xl"
                >
                  {disputing ? '...' : t('member.disputeModal.submitBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
