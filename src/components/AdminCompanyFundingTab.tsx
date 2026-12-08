import React, { useEffect, useState } from 'react';
import {
  User,
  CompanyFundStatus,
  CompanyFundingAllocation,
  CompanyFundingSummary,
  CompanyFundTransaction,
  CompanyFundEvent,
  CompanyFundReconciliation,
  AdminCompanyTask,
} from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { dollarsToCents } from '../config/market.ts';
import {
  Plus,
  Search,
  RefreshCw,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  PauseCircle,
  PlayCircle,
  Lock,
  FileText,
  AlertTriangle,
  Eye,
  X,
  Ban,
  ArrowRightLeft,
} from 'lucide-react';

interface AdminCompanyFundingTabProps {
  currentUser: User;
  onBanner: (msg: { type: 'success' | 'error'; text: string } | null) => void;
  onFundsUpdated?: () => void;
}

const STATUS_BADGE_MAP: Record<CompanyFundStatus, string> = {
  DRAFT: 'bg-slate-800 text-slate-300 border-slate-700',
  PENDING_VERIFICATION: 'bg-amber-950/70 text-amber-300 border-amber-700/70',
  PENDING_APPROVAL: 'bg-sky-950/70 text-sky-300 border-sky-700/70',
  ACTIVE: 'bg-emerald-950/70 text-emerald-300 border-emerald-700/70',
  REJECTED: 'bg-red-950/70 text-red-300 border-red-800',
  SUSPENDED: 'bg-orange-950/70 text-orange-300 border-orange-700/70',
  DEPLETED: 'bg-purple-950/70 text-purple-300 border-purple-700/70',
  CLOSED: 'bg-slate-900 text-slate-400 border-slate-700',
};

const todayIso = () => new Date().toISOString().slice(0, 10);

export const AdminCompanyFundingTab: React.FC<AdminCompanyFundingTabProps> = ({
  currentUser,
  onBanner,
  onFundsUpdated,
}) => {
  const { t, tStatus, formatMoney, formatDateTime, formatNumber } = useLanguage();
  const [allocations, setAllocations] = useState<CompanyFundingAllocation[]>([]);
  const [summary, setSummary] = useState<CompanyFundingSummary | null>(null);
  const [companyTasks, setCompanyTasks] = useState<AdminCompanyTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Create Allocation Modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [formSourceName, setFormSourceName] = useState('');
  const [formAmount, setFormAmount] = useState('');
  const [formCurrency, setFormCurrency] = useState<'USD'>('USD');
  const [formPurpose, setFormPurpose] = useState('');
  const [formContractRef, setFormContractRef] = useState('');
  const [formFundingDate, setFormFundingDate] = useState(todayIso());
  const [formEvidenceRef, setFormEvidenceRef] = useState('');
  const [formEvidenceNotes, setFormEvidenceNotes] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formSubmitImmediately, setFormSubmitImmediately] = useState(false);

  // Selected Allocation Detail
  const [selectedFundId, setSelectedFundId] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<{
    allocation: CompanyFundingAllocation;
    transactions: CompanyFundTransaction[];
    events: CompanyFundEvent[];
    linkedTasks: AdminCompanyTask[];
    reconciliation: CompanyFundReconciliation;
  } | null>(null);
  const [detailSubTab, setDetailSubTab] = useState<'GOVERNANCE' | 'LEDGER' | 'EVENTS' | 'TASKS'>('GOVERNANCE');

  // Detail Form Controls
  const [editEvidenceRef, setEditEvidenceRef] = useState('');
  const [editEvidenceNotes, setEditEvidenceNotes] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editDate, setEditDate] = useState('');
  const [decisionNotes, setDecisionNotes] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [statusReason, setStatusReason] = useState('');

  // Cancel Company Task Modal
  const [cancelTaskTarget, setCancelTaskTarget] = useState<AdminCompanyTask | null>(null);
  const [cancelTaskReason, setCancelTaskReason] = useState('');

  const loadData = async () => {
    setLoading(true);
    try {
      const [fundsRes, tasksRes] = await Promise.all([
        api.getAdminCompanyFunds({
          status: statusFilter !== 'ALL' ? statusFilter : undefined,
          q: searchQuery.trim() || undefined,
        }),
        api.getAdminCompanyTasks(),
      ]);
      setAllocations(fundsRes.allocations || []);
      setSummary(fundsRes.summary || null);
      setCompanyTasks(tasksRes.tasks || []);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (fundId: string) => {
    try {
      const detail = await api.getAdminCompanyFundDetail(fundId);
      setDetailData(detail);
      setSelectedFundId(fundId);
      setEditEvidenceRef(detail.allocation.evidence_reference || '');
      setEditEvidenceNotes(detail.allocation.evidence_notes || '');
      setEditNotes(detail.allocation.notes || '');
      setEditDate(detail.allocation.actual_funding_date || todayIso());
      setDecisionNotes('');
      setRejectionReason('');
      setStatusReason('');
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  useEffect(() => {
    loadData();
  }, [statusFilter]);

  const refreshAll = async (fundIdToReload?: string | null) => {
    await loadData();
    if (fundIdToReload) {
      await loadDetail(fundIdToReload);
    }
    onFundsUpdated?.();
  };

  const handleRegisterAllocation = async (e: React.FormEvent) => {
    e.preventDefault();
    const centsAmount = dollarsToCents(Number(formAmount));
    if (!Number.isSafeInteger(centsAmount) || centsAmount <= 0) {
      onBanner({ type: 'error', text: t('adminFunding.invalidIntError', { currency: 'USD' }) });
      return;
    }
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.createAdminCompanyFund({
        sourceName: formSourceName,
        allocatedAmount: centsAmount,
        currency: 'USD',
        fundingPurpose: formPurpose,
        contractReference: formContractRef,
        actualFundingDate: formFundingDate,
        evidenceReference: formEvidenceRef.trim() || undefined,
        evidenceNotes: formEvidenceNotes.trim() || undefined,
        notes: formNotes.trim() || undefined,
        submitImmediately: formSubmitImmediately,
      });
      onBanner({ type: 'success', text: res.message });
      setShowCreateModal(false);
      setFormSourceName('');
      setFormAmount('');
      setFormCurrency('USD');
      setFormPurpose('');
      setFormContractRef('');
      setFormFundingDate(todayIso());
      setFormEvidenceRef('');
      setFormEvidenceNotes('');
      setFormNotes('');
      setFormSubmitImmediately(false);
      await refreshAll(res.allocation?.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateDraft = async () => {
    if (!detailData) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.updateAdminCompanyFundDraft(detailData.allocation.id, {
        actualFundingDate: editDate,
        evidenceReference: editEvidenceRef.trim() || undefined,
        evidenceNotes: editEvidenceNotes.trim() || undefined,
        notes: editNotes.trim() || undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await refreshAll(detailData.allocation.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitForVerification = async () => {
    if (!detailData) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.submitAdminCompanyFund(detailData.allocation.id, {
        evidenceReference: editEvidenceRef.trim() || undefined,
        evidenceNotes: editEvidenceNotes.trim() || undefined,
        actualFundingDate: editDate || undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await refreshAll(detailData.allocation.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyDecision = async (decision: 'VERIFY' | 'REJECT') => {
    if (!detailData) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.verifyAdminCompanyFund(detailData.allocation.id, {
        decision,
        notes: decision === 'VERIFY' ? decisionNotes.trim() || undefined : undefined,
        rejectionReason: decision === 'REJECT' ? rejectionReason.trim() : undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await refreshAll(detailData.allocation.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleApproveDecision = async (decision: 'APPROVE' | 'REJECT') => {
    if (!detailData) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.approveAdminCompanyFund(detailData.allocation.id, {
        decision,
        notes: decision === 'APPROVE' ? decisionNotes.trim() || undefined : undefined,
        rejectionReason: decision === 'REJECT' ? rejectionReason.trim() : undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await refreshAll(detailData.allocation.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleGovernanceStatus = async (action: 'SUSPEND' | 'REACTIVATE' | 'CLOSE') => {
    if (!detailData) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.updateAdminCompanyFundStatus(detailData.allocation.id, {
        action,
        reason: statusReason.trim(),
      });
      onBanner({ type: 'success', text: res.message });
      await refreshAll(detailData.allocation.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelCompanyTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTaskTarget) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.cancelAdminCompanyTask(cancelTaskTarget.id, cancelTaskReason.trim());
      onBanner({ type: 'success', text: res.message });
      setCancelTaskTarget(null);
      setCancelTaskReason('');
      await refreshAll(selectedFundId);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const alloc = detailData?.allocation;
  const isCreatorOrSubmitter = Boolean(
    alloc && (alloc.created_by === currentUser.id || alloc.submitted_by === currentUser.id)
  );
  const isVerifier = Boolean(alloc && alloc.verified_by === currentUser.id);
  const canCurrentUserVerify = Boolean(alloc && alloc.status === 'PENDING_VERIFICATION' && !isCreatorOrSubmitter);
  const canCurrentUserApprove = Boolean(
    alloc && alloc.status === 'PENDING_APPROVAL' && !isCreatorOrSubmitter && !isVerifier
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-6 rounded-2xl bg-[#101827] border border-slate-800">
        <div>
          <h2 className="text-base sm:text-lg font-bold text-white font-display flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-amber-400" />
            <span>{t('adminFunding.title')}</span>
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            {t('adminFunding.subtitle')}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={() => setShowCreateModal(true)}
            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-1.5 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('adminFunding.registerBtn')}</span>
          </button>
          <button
            onClick={() => refreshAll(selectedFundId)}
            disabled={loading}
            className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl border border-slate-700 transition-colors"
            title={t('adminFunding.refreshTitle')}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Portfolio KPI Cards */}
      {summary && (() => {
        const byCur = summary.summaryByCurrency && Object.keys(summary.summaryByCurrency).length > 0
          ? summary.summaryByCurrency
          : allocations.reduce<Record<string, {
              authorizedOriginal: number;
              verifiedAllocated: number;
              activeAvailableReserve: number;
              reservedInTasks: number;
              spentRewards: number;
              releasedFromTasks: number;
            }>>((acc, f) => {
              const c = (f.currency || 'USD').toUpperCase();
              if (!acc[c]) {
                acc[c] = {
                  authorizedOriginal: 0,
                  verifiedAllocated: 0,
                  activeAvailableReserve: 0,
                  reservedInTasks: 0,
                  spentRewards: 0,
                  releasedFromTasks: 0,
                };
              }
              if (f.verified_by && f.status !== 'REJECTED') {
                acc[c].verifiedAllocated += Number(f.allocated_amount || 0);
              }
              if (['ACTIVE', 'DEPLETED', 'SUSPENDED', 'CLOSED'].includes(f.status)) {
                acc[c].authorizedOriginal += Number(f.allocated_amount || 0);
                acc[c].reservedInTasks += Number(f.reserved_amount || 0);
                acc[c].spentRewards += Number(f.spent_amount || 0);
                acc[c].releasedFromTasks += Number(f.released_amount || 0);
              }
              if (f.status === 'ACTIVE' && f.verified_by && f.approved_by) {
                acc[c].activeAvailableReserve += Number(f.remaining_amount || 0);
              }
              return acc;
            }, {});
        const currencies = Object.keys(byCur).sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
        const fmtPool = (
          field: 'authorizedOriginal' | 'verifiedAllocated' | 'activeAvailableReserve' | 'reservedInTasks' | 'spentRewards' | 'releasedFromTasks',
          fallback: number
        ) =>
          currencies.length > 0
            ? currencies.map((c) => formatMoney(Number((byCur as any)[c][field] || 0), c)).join(' · ')
            : formatMoney(fallback, 'USD');

        return (
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('adminFunding.kpiAuthorized')}</div>
            <div className="text-sm font-bold font-mono text-white tabular-nums">
              {fmtPool('authorizedOriginal', summary.authorizedOriginalRwf)}
            </div>
            <div className="text-[10px] text-slate-500">
              {t('adminFunding.kpiVerifiedLine', { val: fmtPool('verifiedAllocated', summary.verifiedAllocatedRwf ?? summary.authorizedOriginalRwf) })}
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-emerald-900/50 space-y-1">
            <div className="text-[11px] text-emerald-300">{t('adminFunding.kpiActiveReserve')}</div>
            <div className="text-sm font-bold font-mono text-emerald-400 tabular-nums">
              {fmtPool('activeAvailableReserve', summary.activeAvailableReserveRwf)}
            </div>
            <div className="text-[10px] text-slate-400">
              {t('adminFunding.kpiActiveCount', { active: summary.activeCount, depleted: summary.depletedCount })}
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('adminFunding.kpiReserved')}</div>
            <div className="text-sm font-bold font-mono text-amber-300 tabular-nums">
              {fmtPool('reservedInTasks', summary.reservedInTasksRwf)}
            </div>
            <div className="text-[10px] text-slate-500">{t('adminFunding.kpiReservedSub')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('adminFunding.kpiSpent')}</div>
            <div className="text-sm font-bold font-mono text-sky-300 tabular-nums">
              {fmtPool('spentRewards', summary.spentRewardsRwf)}
            </div>
            <div className="text-[10px] text-slate-500">{t('adminFunding.kpiSpentSub')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('adminFunding.kpiReleased')}</div>
            <div className="text-sm font-bold font-mono text-slate-200 tabular-nums">
              {fmtPool('releasedFromTasks', summary.releasedFromTasksRwf)}
            </div>
            <div className="text-[10px] text-slate-500">{t('adminFunding.kpiReleasedSub')}</div>
          </div>

          <div className="p-4 rounded-xl bg-[#101827] border border-amber-900/40 space-y-1">
            <div className="text-[11px] text-amber-300">{t('adminFunding.kpiPendingGov')}</div>
            <div className="text-base font-bold font-mono text-white tabular-nums">
              {summary.draftCount + summary.pendingVerificationCount + summary.pendingApprovalCount}
            </div>
            <div className="text-[10px] text-slate-400">
              {t('adminFunding.kpiPendingBreak', {
                draft: summary.draftCount,
                verify: summary.pendingVerificationCount,
                approve: summary.pendingApprovalCount,
              })}
            </div>
          </div>
        </div>
        );
      })()}

      {/* Filter & Search Bar */}
      <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 text-xs">
          {['ALL', 'DRAFT', 'PENDING_VERIFICATION', 'PENDING_APPROVAL', 'ACTIVE', 'SUSPENDED', 'DEPLETED', 'REJECTED', 'CLOSED'].map(
            (st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-2.5 py-1.5 rounded-lg font-semibold whitespace-nowrap transition-colors ${
                  statusFilter === st
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'bg-slate-900 text-slate-400 hover:text-slate-200 border border-slate-800'
                }`}
              >
                {st === 'ALL' ? t('adminFunding.filterAll') : tStatus(st)}
              </button>
            )
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            loadData();
          }}
          className="flex items-center gap-2"
        >
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('adminFunding.searchPlaceholder')}
              className="pl-8 pr-3 py-1.5 text-xs rounded-lg bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-amber-400"
            />
          </div>
          <button
            type="submit"
            className="px-3 py-1.5 text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg border border-slate-700"
          >
            {t('common.filter')}
          </button>
        </form>
      </div>

      {/* Main Split: Allocations Table + Inspection Drawer */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className={`${detailData ? 'xl:col-span-6' : 'xl:col-span-12'} p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4`}>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white font-display">
              {t('adminFunding.allocationsTitle', { count: allocations.length })}
            </h3>
            <span className="text-[11px] text-slate-400">{t('adminFunding.allocationsHint')}</span>
          </div>

          {allocations.length === 0 ? (
            <div className="p-10 text-center text-xs text-slate-400 border border-dashed border-slate-800 rounded-xl">
              {t('adminFunding.allocationsEmpty')}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                    <th className="py-2.5 pr-3">{t('adminFunding.colRefSource')}</th>
                    <th className="py-2.5 pr-3">{t('common.status')}</th>
                    <th className="py-2.5 pr-3 text-right">{t('adminFunding.colOriginal')}</th>
                    <th className="py-2.5 pr-3 text-right">{t('adminFunding.colAvailable')}</th>
                    <th className="py-2.5 pr-3 text-right">{t('adminFunding.colResSpent')}</th>
                    <th className="py-2.5 text-right">{t('common.action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {allocations.map((f) => (
                    <tr
                      key={f.id}
                      className={`hover:bg-slate-900/50 transition-colors ${selectedFundId === f.id ? 'bg-amber-950/20' : ''}`}
                    >
                      <td className="py-3 pr-3">
                        <div className="font-mono text-[11px] text-amber-300 font-semibold">
                          {f.fund_reference || f.id}
                        </div>
                        <div className="font-semibold text-white">{f.source_name}</div>
                        <div className="text-[10px] text-slate-400">
                          {t('adminFunding.contractDateLine', {
                            contract: f.contract_reference || '—',
                            date: f.actual_funding_date || '—',
                          })}
                        </div>
                      </td>
                      <td className="py-3 pr-3">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold border whitespace-nowrap ${STATUS_BADGE_MAP[f.status] || STATUS_BADGE_MAP.DRAFT}`}>
                          {tStatus(f.status)}
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-right font-mono text-slate-300 tabular-nums whitespace-nowrap">
                        {formatMoney(Number(f.allocated_amount || 0), f.currency || 'USD')}
                      </td>
                      <td className="py-3 pr-3 text-right font-mono font-bold text-emerald-400 tabular-nums whitespace-nowrap">
                        {formatMoney(Number(f.remaining_amount || 0), f.currency || 'USD')}
                      </td>
                      <td className="py-3 pr-3 text-right font-mono text-[11px] text-slate-300 tabular-nums whitespace-nowrap">
                        <div>{t('adminFunding.resShort', { amount: formatMoney(Number(f.reserved_amount || 0), f.currency || 'USD') })}</div>
                        <div className="text-sky-300">{t('adminFunding.sptShort', { amount: formatMoney(Number(f.spent_amount || 0), f.currency || 'USD') })}</div>
                      </td>
                      <td className="py-3 text-right">
                        <button
                          onClick={() => loadDetail(f.id)}
                          className="px-2.5 py-1.5 text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-amber-300 rounded-lg border border-slate-700 inline-flex items-center gap-1"
                        >
                          <Eye className="w-3 h-3" />
                          <span>{t('adminFunding.inspectBtn')}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Detail & Governance Panel */}
        {detailData && alloc && (
          <div className="xl:col-span-6 p-6 rounded-2xl bg-[#101827] border border-slate-700/80 space-y-5">
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-4">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs font-bold text-amber-300">{alloc.fund_reference || alloc.id}</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${STATUS_BADGE_MAP[alloc.status]}`}>
                    {tStatus(alloc.status)}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                      detailData.reconciliation.isBalanced
                        ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                        : 'bg-red-950 text-red-300 border-red-800'
                    }`}
                  >
                    {detailData.reconciliation.isBalanced
                      ? t('adminWallets.ledgerBalancedBadge')
                      : t('adminWallets.ledgerDiscrepancyBadge')}
                  </span>
                </div>
                <h3 className="text-base font-bold text-white font-display mt-1">{alloc.source_name}</h3>
                <p className="text-xs text-slate-400 mt-0.5">{alloc.funding_purpose || t('adminFunding.noPurpose')}</p>
              </div>
              <button
                onClick={() => {
                  setSelectedFundId(null);
                  setDetailData(null);
                }}
                className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!detailData.reconciliation.isBalanced && (
              <div className="p-3 rounded-xl bg-red-950/60 border border-red-800 text-xs text-red-200 space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4" />
                  <span>{t('adminFunding.reconMismatch')}</span>
                </div>
                {detailData.reconciliation.discrepancies.map((d, idx) => (
                  <div key={idx}>· {d}</div>
                ))}
              </div>
            )}

            {/* 8 required separated financial buckets */}
            {(() => {
              const allocCur = alloc.currency || 'USD';
              const verifiedAmt = alloc.verified_by ? Number(alloc.allocated_amount || 0) : 0;
              const remainingBalance = Math.max(
                0,
                Number(alloc.allocated_amount || 0) - Number(alloc.spent_amount || 0) - Number(alloc.adjusted_amount || 0)
              );
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center font-mono">
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminFunding.bucketOriginal')}</div>
                    <div className="text-xs font-bold text-white">{formatMoney(Number(alloc.allocated_amount || 0), allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-indigo-300 font-sans">{t('adminFunding.bucketVerified')}</div>
                    <div className="text-xs font-bold text-indigo-300">{formatMoney(verifiedAmt, allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-emerald-900/50">
                    <div className="text-[10px] text-emerald-300 font-sans">{t('adminFunding.bucketAvailable')}</div>
                    <div className="text-xs font-bold text-emerald-400">{formatMoney(Number(alloc.remaining_amount || 0), allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-amber-300 font-sans">{t('adminFunding.bucketReserved')}</div>
                    <div className="text-xs font-bold text-amber-300">{formatMoney(Number(alloc.reserved_amount || 0), allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-sky-300 font-sans">{t('adminFunding.bucketSpent')}</div>
                    <div className="text-xs font-bold text-sky-300">{formatMoney(Number(alloc.spent_amount || 0), allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminFunding.bucketReleased')}</div>
                    <div className="text-xs font-bold text-slate-200">{formatMoney(Number(alloc.released_amount || 0), allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-emerald-200 font-sans">{t('adminFunding.bucketRemaining')}</div>
                    <div className="text-xs font-bold text-white">{formatMoney(remainingBalance, allocCur)}</div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminFunding.bucketStatus')}</div>
                    <div className="text-[11px] font-bold text-amber-300 mt-0.5">{tStatus(alloc.status)}</div>
                    {Number(alloc.adjusted_amount || 0) > 0 && (
                      <div className="text-[9px] text-slate-500">
                        {t('adminFunding.adjShort', { amount: formatMoney(Number(alloc.adjusted_amount || 0), allocCur) })}
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Sub-tabs */}
            <div className="flex items-center gap-2 border-b border-slate-800 pb-2 text-xs">
              {(['GOVERNANCE', 'LEDGER', 'EVENTS', 'TASKS'] as const).map((tabKey) => (
                <button
                  key={tabKey}
                  onClick={() => setDetailSubTab(tabKey)}
                  className={`px-3 py-1.5 rounded-lg font-semibold transition-colors ${
                    detailSubTab === tabKey ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {tabKey === 'GOVERNANCE' && t('adminFunding.subTab.GOVERNANCE')}
                  {tabKey === 'LEDGER' && t('adminFunding.subTab.LEDGER', { count: detailData.transactions.length })}
                  {tabKey === 'EVENTS' && t('adminFunding.subTab.EVENTS', { count: detailData.events.length })}
                  {tabKey === 'TASKS' && t('adminFunding.subTab.TASKS', { count: detailData.linkedTasks.length })}
                </button>
              ))}
            </div>

            {detailSubTab === 'GOVERNANCE' && (
              <div className="space-y-4 text-xs">
                {/* Metadata & Governance Chain */}
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldContractRef')}</div>
                    <div className="font-mono text-white font-semibold">{alloc.contract_reference || '—'}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldFundingDate')}</div>
                    <div className="font-mono text-white font-semibold">{alloc.actual_funding_date || '—'}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldEvidenceRef')}</div>
                    <div className="font-mono text-amber-300">{alloc.evidence_reference || t('adminFunding.notAttached')}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldEvidenceNotes')}</div>
                    <div className="text-slate-300">{alloc.evidence_notes || '—'}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldCreatedBy')}</div>
                    <div className="text-slate-200">{alloc.submitted_by_email || alloc.created_by_email || '—'}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldVerifiedBy')}</div>
                    <div className="text-slate-200">{alloc.verified_by_email || t('adminFunding.pendingVerifier')}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400 uppercase">{t('adminFunding.fieldApprovedBy')}</div>
                    <div className="text-slate-200">{alloc.approved_by_email || t('adminFunding.pendingApprover')}</div>
                  </div>
                  {(alloc.rejection_reason || alloc.suspension_reason || alloc.closure_reason) && (
                    <div className="sm:col-span-2 p-2.5 rounded-lg bg-red-950/30 border border-red-900/50 text-red-200">
                      <strong>{t('adminFunding.reasonPrefix')}</strong>{' '}
                      {alloc.rejection_reason || alloc.suspension_reason || alloc.closure_reason}
                    </div>
                  )}
                </div>

                {/* Stage-specific Controls */}
                {alloc.status === 'DRAFT' && (
                  <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-700 space-y-3">
                    <div className="font-bold text-white flex items-center gap-1.5">
                      <FileText className="w-4 h-4 text-amber-400" />
                      <span>{t('adminFunding.stage1Title')}</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.evidenceInputLabel')}</label>
                        <input
                          type="text"
                          value={editEvidenceRef}
                          onChange={(e) => setEditEvidenceRef(e.target.value)}
                          placeholder={t('adminFunding.evidencePlaceholder')}
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.actualDateLabel')}</label>
                        <input
                          type="date"
                          value={editDate}
                          onChange={(e) => setEditDate(e.target.value)}
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.evidenceDetailsLabel')}</label>
                      <textarea
                        rows={2}
                        value={editEvidenceNotes}
                        onChange={(e) => setEditEvidenceNotes(e.target.value)}
                        placeholder={t('adminFunding.evidenceDetailsPlaceholder')}
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 justify-end">
                      <button
                        type="button"
                        onClick={handleUpdateDraft}
                        disabled={busy}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold border border-slate-700 disabled:opacity-50"
                      >
                        {t('adminFunding.saveDraftBtn')}
                      </button>
                      <button
                        type="button"
                        onClick={handleSubmitForVerification}
                        disabled={busy}
                        className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold disabled:opacity-50"
                      >
                        {t('adminFunding.submitVerifyBtn')}
                      </button>
                    </div>
                  </div>
                )}

                {alloc.status === 'PENDING_VERIFICATION' && (
                  <div className="p-4 rounded-xl bg-amber-950/20 border border-amber-800/50 space-y-3">
                    <div className="font-bold text-amber-300">{t('adminFunding.stage2Title')}</div>
                    {!canCurrentUserVerify ? (
                      <div className="p-3 rounded-lg bg-slate-950/70 border border-amber-700/40 text-amber-200 flex items-start gap-2">
                        <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{t('adminFunding.sodVerifyLock', { email: currentUser.email })}</span>
                      </div>
                    ) : (
                      <>
                        <div>
                          <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.verifyNotesLabel')}</label>
                          <input
                            type="text"
                            value={decisionNotes}
                            onChange={(e) => setDecisionNotes(e.target.value)}
                            placeholder={t('adminFunding.verifyNotesPlaceholder')}
                            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.rejectReasonLabel')}</label>
                          <input
                            type="text"
                            value={rejectionReason}
                            onChange={(e) => setRejectionReason(e.target.value)}
                            placeholder={t('adminFunding.rejectPlaceholder')}
                            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => handleVerifyDecision('REJECT')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-red-950 hover:bg-red-900 text-red-200 font-bold border border-red-800 flex items-center gap-1 disabled:opacity-50"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{t('adminFunding.rejectAllocationBtn')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleVerifyDecision('VERIFY')}
                            disabled={busy}
                            className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{t('adminFunding.verifyQueueBtn')}</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {alloc.status === 'PENDING_APPROVAL' && (
                  <div className="p-4 rounded-xl bg-sky-950/20 border border-sky-800/50 space-y-3">
                    <div className="font-bold text-sky-300">{t('adminFunding.stage3Title')}</div>
                    {!canCurrentUserApprove ? (
                      <div className="p-3 rounded-lg bg-slate-950/70 border border-sky-700/40 text-sky-200 flex items-start gap-2">
                        <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{t('adminFunding.sodApproveLock', { email: alloc.verified_by_email || '—' })}</span>
                      </div>
                    ) : (
                      <>
                        <div>
                          <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.approveNotesLabel')}</label>
                          <input
                            type="text"
                            value={decisionNotes}
                            onChange={(e) => setDecisionNotes(e.target.value)}
                            placeholder={t('adminFunding.approveNotesPlaceholder')}
                            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.rejectReasonLabel')}</label>
                          <input
                            type="text"
                            value={rejectionReason}
                            onChange={(e) => setRejectionReason(e.target.value)}
                            placeholder={t('adminFunding.rejectPlaceholder')}
                            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => handleApproveDecision('REJECT')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-red-950 hover:bg-red-900 text-red-200 font-bold border border-red-800 flex items-center gap-1 disabled:opacity-50"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{t('adminFunding.rejectActivationBtn')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleApproveDecision('APPROVE')}
                            disabled={busy}
                            className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold flex items-center gap-1 disabled:opacity-50"
                          >
                            <ShieldCheck className="w-3.5 h-3.5" />
                            <span>{t('adminFunding.approveActivateBtn')}</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}

                {['ACTIVE', 'DEPLETED', 'SUSPENDED'].includes(alloc.status) && (
                  <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
                    <div className="font-bold text-white flex items-center gap-1.5">
                      <ArrowRightLeft className="w-4 h-4 text-slate-400" />
                      <span>{t('adminFunding.lifecycleTitle')}</span>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-300 mb-1">{t('adminFunding.govReasonLabel')}</label>
                      <input
                        type="text"
                        value={statusReason}
                        onChange={(e) => setStatusReason(e.target.value)}
                        placeholder={t('adminFunding.govReasonPlaceholder')}
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white"
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {['ACTIVE', 'DEPLETED'].includes(alloc.status) && (
                        <button
                          type="button"
                          onClick={() => handleGovernanceStatus('SUSPEND')}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-lg bg-orange-950 hover:bg-orange-900 text-orange-200 font-semibold border border-orange-800 flex items-center gap-1 disabled:opacity-50"
                        >
                          <PauseCircle className="w-3.5 h-3.5" />
                          <span>{t('adminFunding.suspendBtn')}</span>
                        </button>
                      )}
                      {alloc.status === 'SUSPENDED' && (
                        <button
                          type="button"
                          onClick={() => handleGovernanceStatus('REACTIVATE')}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-lg bg-emerald-950 hover:bg-emerald-900 text-emerald-200 font-semibold border border-emerald-800 flex items-center gap-1 disabled:opacity-50"
                        >
                          <PlayCircle className="w-3.5 h-3.5" />
                          <span>{t('adminFunding.reactivateBtn')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleGovernanceStatus('CLOSE')}
                        disabled={busy || Number(alloc.reserved_amount || 0) > 0}
                        title={
                          Number(alloc.reserved_amount || 0) > 0
                            ? t('adminFunding.closeDisabledTitle')
                            : t('adminFunding.closeTitle')
                        }
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-200 hover:text-red-200 font-semibold border border-slate-700 flex items-center gap-1 disabled:opacity-40"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>{t('adminFunding.closeBtn')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {detailSubTab === 'LEDGER' && (
              <div className="overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-left text-[11px] font-mono">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 pr-2">{t('adminWallets.colRefType')}</th>
                      <th className="py-2 pr-2 text-right">{t('adminWallets.colAmount')}</th>
                      <th className="py-2 pr-2 text-right">{t('adminFunding.ledgerColAvail')}</th>
                      <th className="py-2 pr-2 text-right">{t('adminFunding.ledgerColRes')}</th>
                      <th className="py-2">{t('adminFunding.ledgerColNotesActor')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {detailData.transactions.map((tx) => {
                      const txCur = (tx as any).currency || alloc.currency || 'USD';
                      return (
                        <tr key={tx.id} className="hover:bg-slate-900/40">
                          <td className="py-2 pr-2">
                            <div className="text-amber-300 font-bold">{tStatus(tx.transaction_type)}</div>
                            <div className="text-[10px] text-slate-500">{tx.transaction_reference}</div>
                          </td>
                          <td className="py-2 pr-2 text-right text-white font-bold">
                            {formatMoney(Number(tx.amount), txCur)}
                          </td>
                          <td className="py-2 pr-2 text-right text-emerald-300">
                            {formatMoney(Number(tx.available_before), txCur)}→{formatMoney(Number(tx.available_after), txCur)}
                          </td>
                          <td className="py-2 pr-2 text-right text-amber-200">
                            {formatMoney(Number(tx.reserved_before), txCur)}→{formatMoney(Number(tx.reserved_after), txCur)}
                          </td>
                          <td className="py-2 font-sans text-slate-300">
                            <div>{tx.notes || tx.task_title || '—'}</div>
                            <div className="text-[10px] text-slate-500">
                              {tx.actor_email || tx.actor_id} · {formatDateTime(tx.created_at)}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {detailSubTab === 'EVENTS' && (
              <div className="space-y-2 max-h-80 overflow-y-auto text-xs">
                {detailData.events.map((ev) => (
                  <div key={ev.id} className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-amber-300">{tStatus(ev.event_type)}</span>
                      <span className="text-[10px] text-slate-400 font-mono">
                        {ev.from_status ? tStatus(ev.from_status) : '—'} → {tStatus(ev.to_status)}
                      </span>
                    </div>
                    {ev.notes && <div className="text-slate-200">{ev.notes}</div>}
                    <div className="text-[10px] text-slate-500">
                      {t('adminFunding.eventsActor', {
                        email: ev.actor_email || ev.actor_id,
                        role: ev.actor_role || 'ADMIN',
                        date: formatDateTime(ev.created_at),
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {detailSubTab === 'TASKS' && (
              <div className="space-y-2 max-h-80 overflow-y-auto text-xs">
                {detailData.linkedTasks.length === 0 ? (
                  <div className="p-6 text-center text-slate-400">{t('adminFunding.noLinkedTasks')}</div>
                ) : (
                  detailData.linkedTasks.map((tk) => (
                    <div key={tk.id} className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold text-white">{tk.title}</div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          {t('adminFunding.linkedTaskMeta', {
                            status: tStatus(tk.status),
                            budget: formatMoney(Number(tk.total_allocated || tk.total_budget || 0), alloc.currency || 'USD'),
                            spent: formatMoney(Number(tk.disbursed_amount || 0), alloc.currency || 'USD'),
                          })}
                        </div>
                      </div>
                      {!['CANCELLED', 'COMPLETED'].includes(tk.status) && (
                        <button
                          type="button"
                          onClick={() => {
                            setCancelTaskTarget(tk);
                            setCancelTaskReason('');
                          }}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-red-950 hover:bg-red-900 text-red-200 border border-red-800 rounded-lg"
                        >
                          {t('adminFunding.cancelReleaseBtn')}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Company Tasks & Unspent Reserve Release Management */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-white font-display">{t('adminFunding.companyTasksTitle')}</h3>
            <p className="text-xs text-slate-400">
              {t('adminFunding.companyTasksSub')}
            </p>
          </div>
          <span className="text-xs font-mono text-slate-400">
            {t('adminFunding.companyTasksCount', { count: companyTasks.length })}
          </span>
        </div>

        {companyTasks.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-400 border border-dashed border-slate-800 rounded-xl">
            {t('adminFunding.companyTasksEmpty')}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2 pr-3">{t('adminFunding.colTask')}</th>
                  <th className="py-2 pr-3">{t('adminFunding.colAllocRef')}</th>
                  <th className="py-2 pr-3">{t('common.status')}</th>
                  <th className="py-2 pr-3 text-right">{t('adminFunding.colAllocated')}</th>
                  <th className="py-2 pr-3 text-right">{t('adminFunding.colReserved')}</th>
                  <th className="py-2 pr-3 text-right">{t('adminFunding.colDisbursed')}</th>
                  <th className="py-2 pr-3 text-right">{t('adminFunding.colReleased')}</th>
                  <th className="py-2 text-right">{t('adminFunding.colControl')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {companyTasks.map((tk) => (
                  <tr key={tk.id} className="hover:bg-slate-900/40">
                    <td className="py-2.5 pr-3">
                      <div className="font-semibold text-white">{tk.title}</div>
                      <div className="text-[10px] text-slate-400">
                        {t('adminFunding.taskRowMeta', {
                          category: tk.category_name || '—',
                          done: tk.completed_assignments_count,
                          max: tk.max_assignments,
                          reward: formatMoney(Number(tk.reward_amount), (tk as any).currency || 'USD'),
                        })}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-[11px] text-amber-300">
                      {tk.fund_reference || tk.funding_source_name || tk.funding_source_id || '—'}
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-800 text-slate-200 border border-slate-700">
                        {tStatus(tk.status)}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-white whitespace-nowrap">
                      {formatMoney(Number(tk.total_allocated ?? tk.total_budget ?? 0), tk.fund_currency || tk.currency || 'USD')}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-amber-300 whitespace-nowrap">
                      {formatMoney(Number(tk.reserved_amount || 0), tk.fund_currency || tk.currency || 'USD')}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-sky-300 whitespace-nowrap">
                      {formatMoney(Number(tk.disbursed_amount || 0), tk.fund_currency || tk.currency || 'USD')}
                    </td>
                    <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-emerald-300 whitespace-nowrap">
                      {formatMoney(Number(tk.released_amount || 0), tk.fund_currency || tk.currency || 'USD')}
                    </td>
                    <td className="py-2.5 text-right">
                      {!['CANCELLED', 'COMPLETED'].includes(tk.status) ? (
                        <button
                          type="button"
                          onClick={() => {
                            setCancelTaskTarget(tk);
                            setCancelTaskReason('');
                          }}
                          className="px-2.5 py-1 text-[11px] font-semibold bg-red-950 hover:bg-red-900 text-red-200 border border-red-800 rounded-lg"
                        >
                          {t('adminFunding.cancelReleaseBtn')}
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-500">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal: Register New Company Funding Allocation */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold text-white font-display">{t('adminFunding.createModalTitle')}</h3>
                <p className="text-[11px] text-slate-400">
                  {t('adminFunding.createModalSub')}
                </p>
              </div>
              <button onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form onSubmit={handleRegisterAllocation} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-1">
                  <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formSourceLabel')}</label>
                  <input
                    type="text"
                    required
                    value={formSourceName}
                    onChange={(e) => setFormSourceName(e.target.value)}
                    placeholder={t('adminFunding.formSourcePlaceholder')}
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formCurrencyLabel')}</label>
                  <div className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-amber-300 font-mono font-bold">
                    USD ($)
                  </div>
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">
                    {t('adminFunding.formAmountLabel', { currency: 'USD' })}
                  </label>
                  <input
                    type="number"
                    required
                    min={1}
                    step="0.01"
                    value={formAmount}
                    onChange={(e) => setFormAmount(e.target.value)}
                    placeholder="5000.00"
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formPurposeLabel')}</label>
                <input
                  type="text"
                  required
                  value={formPurpose}
                  onChange={(e) => setFormPurpose(e.target.value)}
                  placeholder={t('adminFunding.formPurposePlaceholder')}
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formContractLabel')}</label>
                  <input
                    type="text"
                    required
                    value={formContractRef}
                    onChange={(e) => setFormContractRef(e.target.value)}
                    placeholder="BOARD-RES-2026-09"
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.actualDateLabel')}</label>
                  <input
                    type="date"
                    required
                    value={formFundingDate}
                    onChange={(e) => setFormFundingDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminFunding.formEvidenceLabel', { req: formSubmitImmediately ? '*' : t('adminFunding.formDraftOpt') })}
                </label>
                <input
                  type="text"
                  required={formSubmitImmediately}
                  value={formEvidenceRef}
                  onChange={(e) => setFormEvidenceRef(e.target.value)}
                  placeholder="RAWBANK-CD-USD-WIRE-20260615-441"
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formEvidenceNotesLabel')}</label>
                <textarea
                  rows={2}
                  value={formEvidenceNotes}
                  onChange={(e) => setFormEvidenceNotes(e.target.value)}
                  placeholder={t('adminFunding.formEvidenceNotesPlaceholder')}
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.formAdminNotesLabel')}</label>
                <input
                  type="text"
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  placeholder={t('adminFunding.formAdminNotesPlaceholder')}
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <label className="flex items-center gap-2 p-3 rounded-xl bg-slate-900 border border-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={formSubmitImmediately}
                  onChange={(e) => setFormSubmitImmediately(e.target.checked)}
                />
                <span>{t('adminFunding.formSubmitNow')}</span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 rounded-xl text-slate-300 hover:bg-slate-800 font-semibold"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2 rounded-xl font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] disabled:opacity-50"
                >
                  {formSubmitImmediately ? t('adminFunding.submitImmediateBtn') : t('adminFunding.saveDraftAllocBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Cancel Company Task & Release Unspent Reserve */}
      {cancelTaskTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4 text-slate-200">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white font-display">{t('adminFunding.cancelModalTitle')}</h3>
              <button onClick={() => setCancelTaskTarget(null)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <div className="text-xs space-y-1 text-slate-300">
              <div>
                {t('adminFunding.cancelModalTask', { title: cancelTaskTarget.title })}
              </div>
              <div className="font-mono text-emerald-300">
                {t('adminFunding.cancelModalReturn', {
                  amount: formatMoney(
                    Math.max(
                      0,
                      Number(cancelTaskTarget.total_allocated ?? cancelTaskTarget.total_budget ?? 0) -
                        Number(cancelTaskTarget.disbursed_amount || 0) -
                        Number(cancelTaskTarget.released_amount || 0)
                    ),
                    (cancelTaskTarget as any).currency || 'USD'
                  ),
                })}
              </div>
            </div>
            <form onSubmit={handleCancelCompanyTask} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminFunding.cancelReasonLabel')}</label>
                <textarea
                  required
                  minLength={5}
                  rows={3}
                  value={cancelTaskReason}
                  onChange={(e) => setCancelTaskReason(e.target.value)}
                  placeholder={t('adminFunding.cancelReasonPlaceholder')}
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
                />
              </div>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setCancelTaskTarget(null)}
                  className="px-4 py-2 rounded-xl text-slate-300 hover:bg-slate-800 font-semibold"
                >
                  {t('adminFunding.keepTaskBtn')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold disabled:opacity-50"
                >
                  {t('adminFunding.confirmCancelBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
