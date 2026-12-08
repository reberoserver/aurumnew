import React, { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { dollarsToCents, centsToDollarsNumber } from '../config/market.ts';
import {
  Gift,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Wallet,
  Settings,
  Banknote,
} from 'lucide-react';

interface AdminReferralsTabProps {
  onBanner: (msg: { type: 'success' | 'error'; text: string }) => void;
}

const ADMIN_STATUS_STYLE: Record<string, string> = {
  REGISTERED: 'text-slate-300 border-slate-700 bg-slate-900',
  PENDING_QUALIFICATION: 'text-slate-300 border-slate-700 bg-slate-900',
  QUALIFYING_TASK_COMPLETED: 'text-sky-300 border-sky-700/60 bg-sky-950/40',
  ELIGIBLE: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  PENDING_BUDGET: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  PENDING_ADMIN_REVIEW: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  APPROVED: 'text-emerald-300 border-emerald-700/60 bg-emerald-950/40',
  APPROVED_FOR_PAYMENT: 'text-emerald-300 border-emerald-700/60 bg-emerald-950/40',
  PAID: 'text-emerald-400 border-emerald-600/60 bg-emerald-950/60',
  CREDITED: 'text-emerald-300 border-emerald-600/60 bg-emerald-950/50',
  REVERSED: 'text-purple-300 border-purple-700/60 bg-purple-950/40',
  REVERSAL_PENDING: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  BLOCKED_SUSPICIOUS: 'text-red-300 border-red-700/70 bg-red-950/50',
  BLOCKED_INELIGIBLE: 'text-red-300 border-red-800/60 bg-red-950/40',
  CANCELLED_PAYMENT_REVERSED: 'text-slate-400 border-slate-700 bg-slate-900',
  SKIPPED: 'text-slate-400 border-slate-700 bg-slate-900',
  REJECTED: 'text-red-300 border-red-800/60 bg-red-950/40',
  FLAGGED: 'text-red-300 border-red-700/70 bg-red-950/50',
  FLAGGED_FOR_REVIEW: 'text-red-300 border-red-700/70 bg-red-950/50',
};

const MANUAL_PAYMENT_METHODS = [
  'MANUAL_TREASURY_USD',
  'USD_BANK_TRANSFER_MANUAL',
  'USD_MOBILE_MONEY_MANUAL',
  'BANK_TRANSFER',
  'PESAPAL_MANUAL',
  'CHEQUE',
  'INTERNAL_SETTLEMENT',
] as const;

export const AdminReferralsTab: React.FC<AdminReferralsTabProps> = ({ onBanner }) => {
  const { t, language, tStatus, formatMoney, formatDate, formatDateTime } = useLanguage();
  const [data, setData] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [referredTypeFilter, setReferredTypeFilter] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Campaign settings form (USD dollars converted to integer USD cents)
  const [isActive, setIsActive] = useState(true);
  const [bonusAmountUsd, setBonusAmountUsd] = useState('2');
  const [minRewardUsd, setMinRewardUsd] = useState('1');
  const [minTasks, setMinTasks] = useState('1');
  const [maxTotalBonuses, setMaxTotalBonuses] = useState('');
  const [maxPerReferrer, setMaxPerReferrer] = useState('25');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [campaignReason, setCampaignReason] = useState('');

  // Marketing budget allocation form (USD dollars converted to integer USD cents)
  const [budgetAction, setBudgetAction] = useState<'ALLOCATE' | 'RECLAIM'>('ALLOCATE');
  const [budgetAmountUsd, setBudgetAmountUsd] = useState('1000');
  const [budgetReason, setBudgetReason] = useState('');

  // Inline decision modal state (avoids window.prompt/alert)
  const [decisionTarget, setDecisionTarget] = useState<{
    referral: any;
    action: 'APPROVE' | 'PAY' | 'REJECT' | 'CLEAR_FLAG';
  } | null>(null);
  const [decisionNotes, setDecisionNotes] = useState('');
  const [payoutRef, setPayoutRef] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('MANUAL_TREASURY_USD');
  const [paymentDate, setPaymentDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [paymentConfirmed, setPaymentConfirmed] = useState(false);

  // REVERSAL_PENDING Finance Admin resolution modal state
  const [reversalTarget, setReversalTarget] = useState<{
    commissionCase: any;
    action: 'COLLECT_DEBIT' | 'APPROVE_DUAL_REVERSAL' | 'REJECT_DUAL_REVERSAL';
  } | null>(null);
  const [reversalNotes, setReversalNotes] = useState('');

  const loadOverview = async (filter = statusFilter, typeFilter = referredTypeFilter) => {
    setLoading(true);
    try {
      const res = await api.getAdminReferralsOverview(filter, typeFilter);
      setData(res);
      if (res.campaign) {
        setIsActive(Number(res.campaign.is_active) === 1);
        setBonusAmountUsd(
          String(centsToDollarsNumber(res.campaign.bonusAmountUsdCents ?? res.campaign.bonus_amount_usd_cents ?? 200))
        );
        setMinRewardUsd(
          String(
            centsToDollarsNumber(
              res.campaign.minQualifyingTaskRewardUsdCents ?? res.campaign.min_qualifying_task_reward_usd_cents ?? 100
            )
          )
        );
        setMinTasks(String(res.campaign.min_qualifying_tasks ?? 1));
        setMaxTotalBonuses(
          res.campaign.max_total_bonuses !== null && res.campaign.max_total_bonuses !== undefined
            ? String(res.campaign.max_total_bonuses)
            : ''
        );
        setMaxPerReferrer(
          res.campaign.max_bonuses_per_referrer !== null && res.campaign.max_bonuses_per_referrer !== undefined
            ? String(res.campaign.max_bonuses_per_referrer)
            : ''
        );
        setStartsAt(res.campaign.starts_at ? String(res.campaign.starts_at).slice(0, 10) : '');
        setEndsAt(res.campaign.ends_at ? String(res.campaign.ends_at).slice(0, 10) : '');
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminReferrals.loadError') });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadOverview(statusFilter, referredTypeFilter);
  }, [statusFilter, referredTypeFilter, language]);

  const handleSaveCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.updateReferralCampaign({
        isActive,
        bonusAmountUsdCents: dollarsToCents(Number(bonusAmountUsd)),
        minQualifyingTaskRewardUsdCents: dollarsToCents(Number(minRewardUsd)),
        minQualifyingTasks: Number(minTasks),
        maxTotalBonuses: maxTotalBonuses.trim() ? Number(maxTotalBonuses) : null,
        maxBonusesPerReferrer: maxPerReferrer.trim() ? Number(maxPerReferrer) : null,
        requireVerifiedReferrer: true,
        startsAt: startsAt.trim() ? startsAt.trim() : null,
        endsAt: endsAt.trim() ? endsAt.trim() : null,
        reason: campaignReason,
      });
      onBanner({ type: 'success', text: t('adminReferrals.rulesSaved') });
      setCampaignReason('');
      await loadOverview();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleBudgetAllocation = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const amountCents = dollarsToCents(Number(budgetAmountUsd));
      const res = await api.allocateReferralBudget({
        action: budgetAction,
        amountUsdCents: amountCents,
        reason: budgetReason,
      });
      const unblocked =
        res.unblockedCount > 0 ? t('adminReferrals.unblockedSuffix', { count: res.unblockedCount }) : '';
      onBanner({
        type: 'success',
        text: t(budgetAction === 'ALLOCATE' ? 'adminReferrals.budgetAllocBanner' : 'adminReferrals.budgetReclaimBanner', {
          amount: formatMoney(amountCents, 'USD'),
          unblocked,
        }),
      });
      setBudgetReason('');
      await loadOverview();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleExecuteDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decisionTarget) return;
    setSaving(true);
    try {
      await api.decideAdminReferral(decisionTarget.referral.id, {
        action: decisionTarget.action,
        notes: decisionNotes,
        ...(decisionTarget.action === 'PAY'
          ? {
              payoutReference: payoutRef.trim(),
              paymentMethod,
              paymentDate,
              paymentConfirmed,
            }
          : {}),
      });
      onBanner({
        type: 'success',
        text: t('adminReferrals.actionApplied', {
          action: t(`adminReferrals.actionLabel.${decisionTarget.action}`),
        }),
      });
      setDecisionTarget(null);
      setDecisionNotes('');
      setPayoutRef('');
      setPaymentConfirmed(false);
      await loadOverview();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleResolveReversal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reversalTarget) return;
    setSaving(true);
    try {
      const res = await api.resolveReversalPendingCommission(reversalTarget.commissionCase.id, {
        action: reversalTarget.action,
        notes: reversalNotes,
      });
      onBanner({
        type: 'success',
        text:
          res.message ||
          t('adminReferrals.reversalProcessed', {
            action: t(`adminReferrals.actionLabel.${reversalTarget.action}`),
          }),
      });
      setReversalTarget(null);
      setReversalNotes('');
      await loadOverview();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleRecheckReversal = async (commissionId: string) => {
    setSaving(true);
    try {
      const res = await api.resolveReversalPendingCommission(commissionId, {
        action: 'RECHECK',
      });
      onBanner({ type: 'success', text: res.message || t('adminReferrals.reconRefreshed') });
      await loadOverview();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="p-8 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400">
        {t('adminReferrals.loading')}
      </div>
    );
  }

  const acc = data?.marketingAccount || {};
  const rec = data?.reconciliation || {};
  const metrics = data?.metrics || {};
  const referrals: any[] = data?.referrals || [];
  const marketingTx: any[] = data?.marketingTransactions || [];
  const purchaseSummary = data?.purchaseCommissionSummary || {};
  const purchaseCommissions: any[] = data?.purchaseCommissions || [];
  const reversalPendingSummary = data?.reversalPendingSummary || {};
  const reversalPendingCases: any[] = data?.reversalPendingCases || [];

  const accCurrency = String(acc.currency || 'USD');
  const campaignCurrency = String(data?.campaign?.currency || accCurrency || 'USD');
  const unitLabel = campaignCurrency;

  return (
    <div className="space-y-6">
      {/* 1. Dedicated Marketing Budget KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="p-4 rounded-xl bg-[#101827] border border-amber-500/30 space-y-1">
          <div className="text-[11px] text-amber-400 font-medium">{t('adminReferrals.kpiAvailable')}</div>
          <div className="text-xl font-bold text-white font-mono tabular-nums">
            {formatMoney(Number(acc.available_balance || 0), accCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">{t('adminReferrals.kpiAvailableSub')}</div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('adminReferrals.kpiReserved')}</div>
          <div className="text-xl font-bold text-sky-400 font-mono tabular-nums">
            {formatMoney(Number(acc.reserved_balance || 0), accCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('adminReferrals.kpiReservedSub', { count: metrics.approvedCount || 0 })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('adminReferrals.kpiDisbursed')}</div>
          <div className="text-xl font-bold text-emerald-400 font-mono tabular-nums">
            {formatMoney(Number(acc.disbursed_balance || 0), accCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('adminReferrals.kpiDisbursedSub', { count: metrics.paidCount || 0 })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-emerald-500/30 space-y-1">
          <div className="text-[11px] text-emerald-300 font-medium">{t('adminReferrals.kpiCommissions')}</div>
          <div className="text-xl font-bold text-emerald-300 font-mono tabular-nums">
            {formatMoney(Number(purchaseSummary.netCreditedUsdCents || 0), String(purchaseSummary.currency || accCurrency))}
          </div>
          <div className="text-[10px] text-slate-400">
            {t('adminReferrals.kpiCommissionsSub', {
              credited: purchaseSummary.creditedCount || 0,
              reversed: purchaseSummary.reversedCount || 0,
            })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('adminReferrals.kpiRecon')}</div>
          <div className={`text-sm font-bold flex items-center gap-1.5 ${rec.balanced ? 'text-emerald-400' : 'text-red-400'}`}>
            {rec.balanced ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            <span>
              {rec.balanced ? t('adminWallets.ledgerBalancedBadge') : t('adminWallets.ledgerDiscrepancyBadge')}
            </span>
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums">
            {t('adminReferrals.kpiReconCounts', {
              members: metrics.memberReferralsCount || 0,
              clients: metrics.clientReferralsCount || 0,
              flagged: metrics.flaggedCount || 0,
            })}
          </div>
        </div>
      </div>

      {/* 2. Marketing Budget Allocation & Programme Rules */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Marketing Budget Control */}
        <form
          onSubmit={handleBudgetAllocation}
          className="lg:col-span-5 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <Wallet className="w-4 h-4 text-amber-400" />
                <span>{t('adminReferrals.budgetBoxTitle')}</span>
              </h3>
              <p className="text-[11px] text-slate-400">{t('adminReferrals.budgetBoxSub')}</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                {t('adminReferrals.operationLabel')}
              </label>
              <select
                value={budgetAction}
                onChange={(e) => setBudgetAction(e.target.value as 'ALLOCATE' | 'RECLAIM')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="ALLOCATE">{t('adminReferrals.opAllocate')}</option>
                <option value="RECLAIM">{t('adminReferrals.opReclaim')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                {t('adminReferrals.amountUnitLabel', { unit: 'USD' })}
              </label>
              <input
                type="number"
                required
                min={0.01}
                step="0.01"
                value={budgetAmountUsd}
                onChange={(e) => setBudgetAmountUsd(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono focus:outline-none focus:border-amber-400"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">
              {t('adminReferrals.budgetReasonLabel')}
            </label>
            <input
              type="text"
              required
              minLength={3}
              value={budgetReason}
              onChange={(e) => setBudgetReason(e.target.value)}
              placeholder={t('adminReferrals.budgetReasonPlaceholder')}
              className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
            />
          </div>

          <button
            type="submit"
            disabled={saving}
            className="w-full py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl transition-all disabled:opacity-50"
          >
            {saving
              ? t('adminReferrals.processingBtn')
              : budgetAction === 'ALLOCATE'
              ? t('adminReferrals.allocateBtn')
              : t('adminReferrals.reclaimBtn')}
          </button>
        </form>

        {/* Campaign Rules Control */}
        <form
          onSubmit={handleSaveCampaign}
          className="lg:col-span-7 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <Settings className="w-4 h-4 text-amber-400" />
                <span>{t('adminReferrals.rulesTitle')}</span>
              </h3>
              <p className="text-[11px] text-slate-400">
                {data?.campaign?.localized_description || data?.campaign?.description || t('adminReferrals.rulesSub')}
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={isActive}
                onChange={(e) => setIsActive(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 text-amber-400"
              />
              <span>{isActive ? t('adminReferrals.progEnabled') : t('adminReferrals.progPaused')}</span>
            </label>
          </div>

          {language === 'en' && data?.campaign?.translationMissing && (
            <div className="px-3 py-2 rounded-lg bg-amber-950/30 border border-amber-700/40 text-[11px] text-amber-300 flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{t('common.translationMissingEn')}</span>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.fixedBonusLabel', { unit: unitLabel })}
              </label>
              <input
                type="number"
                required
                min={0.01}
                step="0.01"
                value={bonusAmountUsd}
                onChange={(e) => setBonusAmountUsd(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.minTaskRewardLabel', { unit: unitLabel })}
              </label>
              <input
                type="number"
                required
                min={0}
                step="0.01"
                value={minRewardUsd}
                onChange={(e) => setMinRewardUsd(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.minTasksLabel')}
              </label>
              <input
                type="number"
                required
                min={1}
                max={20}
                step={1}
                value={minTasks}
                onChange={(e) => setMinTasks(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.capPerReferrerLabel')}
              </label>
              <input
                type="number"
                min={1}
                placeholder={t('adminReferrals.unlimitedPlaceholder')}
                value={maxPerReferrer}
                onChange={(e) => setMaxPerReferrer(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.maxCampaignLabel')}
              </label>
              <input
                type="number"
                min={1}
                placeholder={t('adminReferrals.unlimitedPlaceholder')}
                value={maxTotalBonuses}
                onChange={(e) => setMaxTotalBonuses(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.startsDateLabel')}
              </label>
              <input
                type="date"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.endsDateLabel')}
              </label>
              <input
                type="date"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-300 mb-1">
                {t('adminReferrals.auditChangeLabel')}
              </label>
              <input
                type="text"
                required
                minLength={3}
                value={campaignReason}
                onChange={(e) => setCampaignReason(e.target.value)}
                placeholder={t('adminReferrals.auditChangePlaceholder')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 text-xs font-bold text-slate-950 bg-slate-200 hover:bg-white rounded-xl transition-all disabled:opacity-50"
          >
            {saving ? t('adminReferrals.savingRulesBtn') : t('adminReferrals.saveRulesBtn')}
          </button>
        </form>
      </div>

      {/* 3. Referral Attribution & Abuse Review Table */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
              <Gift className="w-4 h-4 text-amber-400" />
              <span>{t('adminReferrals.queueTitle')}</span>
            </h3>
            <p className="text-[11px] text-slate-400">{t('adminReferrals.queueSub')}</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={referredTypeFilter}
              onChange={(e) => setReferredTypeFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
            >
              <option value="ALL">{t('adminReferrals.filterAllTypes')}</option>
              <option value="MEMBER">{t('adminReferrals.filterMemberTypes')}</option>
              <option value="CLIENT">{t('adminReferrals.filterClientTypes')}</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200"
            >
              <option value="ALL">{t('adminReferrals.filterAllStatuses')}</option>
              <option value="ELIGIBLE">{t('adminReferrals.filterEligible')}</option>
              <option value="PENDING_BUDGET">{t('adminReferrals.filterPendingBudget')}</option>
              <option value="PENDING_QUALIFICATION">{t('adminReferrals.filterPendingQual')}</option>
              <option value="FLAGGED_FOR_REVIEW">{t('adminReferrals.filterFlagged')}</option>
              <option value="SUSPICIOUS">{t('adminReferrals.filterSuspicious')}</option>
              <option value="APPROVED_FOR_PAYMENT">{t('adminReferrals.filterApprovedPay')}</option>
              <option value="PAID">{t('adminReferrals.filterPaid')}</option>
              <option value="REJECTED">{t('adminReferrals.filterRejected')}</option>
            </select>
            <button
              onClick={() => loadOverview(statusFilter, referredTypeFilter)}
              className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-300 hover:bg-slate-800 flex items-center gap-1"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('common.refresh')}</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2.5 pr-3">{t('adminReferrals.colReferrer')}</th>
                <th className="py-2.5 pr-3">{t('adminReferrals.colReferred')}</th>
                <th className="py-2.5 pr-3">{t('adminReferrals.colStageRisk')}</th>
                <th className="py-2.5 pr-3">{t('adminReferrals.colJourney')}</th>
                <th className="py-2.5 pr-3">{t('adminReferrals.colSettlement')}</th>
                <th className="py-2.5 text-right">{t('adminReferrals.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {referrals.map((r) => (
                <tr key={r.id} className="hover:bg-slate-900/40 align-top">
                  <td className="py-3 pr-3">
                    <div className="font-semibold text-white">
                      {r.referrer_type === 'CLIENT'
                        ? r.referrer_business_name || r.referrer_email
                        : `${r.referrer_first_name || ''} ${r.referrer_last_name || ''}`.trim() || r.referrer_email}
                    </div>
                    <div className="text-[11px] text-slate-400 font-mono">
                      {tStatus(r.referrer_type)} · {r.referral_code_used}
                    </div>
                  </td>
                  <td className="py-3 pr-3">
                    <div className="font-semibold text-slate-200 flex items-center gap-1.5">
                      <span>
                        {r.referred_type === 'CLIENT'
                          ? r.referred_business_name || r.referred_email
                          : `${r.referred_first_name || ''} ${r.referred_last_name || ''}`.trim() || r.referred_email}
                      </span>
                      <span className="px-1.5 py-0.5 rounded border border-slate-700 bg-slate-900 text-[9px] font-mono text-slate-300">
                        {r.referred_type === 'CLIENT'
                          ? t('adminReferrals.badgeClient', { type: tStatus(r.referred_client_type || 'BUSINESS') })
                          : t('adminReferrals.badgeMember')}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 font-mono">
                      {r.referred_email} · {t('adminReferrals.ipPrefix', { ip: r.ip_address || t('common.na') })}
                    </div>
                  </td>
                  <td className="py-3 pr-3 space-y-1">
                    <span
                      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold font-mono ${
                        ADMIN_STATUS_STYLE[r.workflow_stage || r.status] ||
                        ADMIN_STATUS_STYLE[r.status] ||
                        'text-slate-300 border-slate-700 bg-slate-900'
                      }`}
                    >
                      {tStatus(r.workflow_stage || r.status)}
                    </span>
                    <div className="text-[10px] font-mono text-slate-500">
                      {t('adminReferrals.dbPrefix', { status: tStatus(r.status) })}
                    </div>
                    {Number(r.is_suspicious) === 1 && (
                      <div className="text-[10px] text-red-300 max-w-xs leading-snug">
                        {t('adminReferrals.flaggedPrefix', { reason: r.suspicion_reason })}
                      </div>
                    )}
                  </td>
                  <td className="py-3 pr-3 font-mono tabular-nums space-y-1">
                    {(() => {
                      const rowCurr = String(r.currency || '').trim().toUpperCase();
                      const revStatus = String(r.currency_review_status || '').trim().toUpperCase();
                      const legacyAmt = Number(r.legacy_display_amount ?? r.bonus_amount_rwf ?? r.reward_amount ?? 0);
                      const isReviewReq =
                        !rowCurr ||
                        ['UNKNOWN', 'REQUIRES_REVIEW'].includes(rowCurr) ||
                        ['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(revStatus);
                      if (isReviewReq) {
                        return (
                          <div className="space-y-0.5">
                            <span className="inline-block px-2 py-0.5 rounded border border-amber-500/40 bg-amber-950/40 text-[10px] font-semibold text-amber-300">
                              {t('adminReferrals.reviewRequiredCurrency', { currency: tStatus(revStatus === 'CONFLICT_REQUIRES_REVIEW' ? 'CONFLICT_REQUIRES_REVIEW' : rowCurr || 'UNKNOWN') })}
                            </span>
                            {legacyAmt > 0 && (
                              <div className="text-[10px] text-slate-400">
                                {t('adminReferrals.unclassifiedLegacyAmt', { amount: legacyAmt.toLocaleString() })}
                              </div>
                            )}
                          </div>
                        );
                      }
                      if (rowCurr === 'RWF' || rowCurr === 'CDF') {
                        return <div className="text-amber-300 font-bold">{formatMoney(legacyAmt, rowCurr)}</div>;
                      }
                      return (
                        <div className="text-amber-300 font-bold">
                          {formatMoney(Number(r.bonus_amount_usd_cents ?? 0), rowCurr || campaignCurrency)}
                        </div>
                      );
                    })()}
                    {r.referred_type === 'CLIENT' && r.client_journey ? (
                      <div className="text-[10px] space-y-0.5 text-slate-300 leading-tight">
                        <div className={r.client_journey.isVerifiedActive ? 'text-emerald-300' : 'text-amber-300'}>
                          {t('adminReferrals.clientStep1', {
                            val: r.client_journey.isVerifiedActive
                              ? t('adminReferrals.clientYes')
                              : `${tStatus(r.client_journey.accountStatus)} / ${tStatus(r.client_journey.verificationStatus)}`,
                          })}
                        </div>
                        <div className={r.client_journey.hasConfirmedDeposit ? 'text-emerald-300' : 'text-slate-400'}>
                          {t('adminReferrals.clientStep2', {
                            count: r.client_journey.confirmedDepositsCount,
                            amount: formatMoney(
                              Number(r.client_journey.confirmedDepositsTotalUsdCents || 0),
                              String(r.client_journey.currency || r.currency || 'USD')
                            ),
                          })}
                        </div>
                        <div className="text-slate-300">
                          {t('adminReferrals.clientStep3', {
                            created: r.client_journey.tasksCreatedCount,
                            submitted: r.client_journey.tasksSubmittedCount,
                          })}
                          <span className={r.client_journey.tasksApprovedCount > 0 ? 'text-emerald-300' : 'text-slate-400'}>
                            {t('adminReferrals.clientApprovedTasks', { count: r.client_journey.tasksApprovedCount })}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-[10px] text-slate-300">
                        {t('adminReferrals.memberJourneyLine', {
                          qual: r.qualifying_tasks_completed,
                          detail: r.member_journey
                            ? t('adminReferrals.memberJourneyCounts', {
                                approved: r.member_journey.approvedTasksCount,
                                submitted: r.member_journey.submittedTasksCount,
                              })
                            : t('adminReferrals.memberQaPath'),
                        })}
                      </div>
                    )}
                  </td>
                  <td className="py-3 pr-3 text-[11px] text-slate-400 max-w-xs">
                    {r.payout_reference ? (
                      <div className="space-y-0.5">
                        <div className="font-mono text-emerald-300">
                          {t('adminReferrals.paidRefLine', { ref: r.payout_reference })}
                        </div>
                        <div className="text-[10px] text-slate-400 font-mono">
                          {r.payment_method
                            ? t(`adminReferrals.payMethod.${r.payment_method}`)
                            : r.reward_payment_method || t('common.na')}{' '}
                          ·{' '}
                          {r.payment_date || r.reward_payment_date
                            ? formatDate(r.payment_date || r.reward_payment_date)
                            : formatDate(r.paid_at)}
                        </div>
                      </div>
                    ) : r.review_notes ? (
                      <div>{r.review_notes}</div>
                    ) : (
                      <span>{t('adminReferrals.registeredAtLine', { date: formatDate(r.created_at) })}</span>
                    )}
                  </td>
                  <td className="py-3 text-right">
                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                      {Number(r.is_suspicious) === 1 && r.status !== 'REJECTED' && (
                        <button
                          onClick={() => {
                            setDecisionTarget({ referral: r, action: 'CLEAR_FLAG' });
                            setDecisionNotes('');
                          }}
                          className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[11px] font-semibold text-amber-300"
                        >
                          {t('adminReferrals.clearFlagBtn')}
                        </button>
                      )}
                      {['PENDING_ADMIN_REVIEW', 'PENDING_BUDGET', 'QUALIFYING_TASK_COMPLETED'].includes(r.status) &&
                        Number(r.is_suspicious) === 0 &&
                        !r.is_legacy_non_usd &&
                        r.payout_eligible_usd !== false &&
                        String(r.currency || '').trim().toUpperCase() === 'USD' &&
                        !['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(String(r.currency_review_status || '').trim().toUpperCase()) && (
                          <button
                            onClick={() => {
                              setDecisionTarget({ referral: r, action: 'APPROVE' });
                              setDecisionNotes(
                                r.referred_type === 'CLIENT'
                                  ? t('adminReferrals.approveNoteClient')
                                  : t('adminReferrals.approveNoteMember')
                              );
                            }}
                            className="px-2.5 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-[11px] font-semibold text-emerald-300"
                          >
                            {t('adminReferrals.approveBonusBtn')}
                          </button>
                        )}
                      {r.status === 'APPROVED' &&
                        !r.is_legacy_non_usd &&
                        r.payout_eligible_usd !== false &&
                        String(r.currency || '').trim().toUpperCase() === 'USD' &&
                        !['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(String(r.currency_review_status || '').trim().toUpperCase()) && (
                          <button
                            onClick={() => {
                              setDecisionTarget({ referral: r, action: 'PAY' });
                              setDecisionNotes('');
                              setPayoutRef('');
                              setPaymentMethod('MANUAL_TREASURY_USD');
                              setPaymentDate(new Date().toISOString().slice(0, 10));
                              setPaymentConfirmed(false);
                            }}
                            className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-[11px] font-semibold text-amber-300 flex items-center gap-1"
                          >
                            <Banknote className="w-3 h-3" />
                            <span>{t('adminReferrals.confirmManualPayBtn')}</span>
                          </button>
                        )}
                      {!['PAID', 'REJECTED'].includes(r.status) && (
                        <button
                          onClick={() => {
                            setDecisionTarget({ referral: r, action: 'REJECT' });
                            setDecisionNotes('');
                          }}
                          className="px-2.5 py-1 rounded bg-red-950/50 hover:bg-red-900/60 border border-red-800/60 text-[11px] font-semibold text-red-300"
                        >
                          {t('adminWallets.rejectAdjBtn')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {referrals.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    {t('adminReferrals.queueEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 4. 10% Purchase-Based Wallet Commissions Audit Table */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
              <Banknote className="w-4 h-4 text-emerald-400" />
              <span>{t('adminReferrals.purchaseTitle')}</span>
            </h3>
            <p className="text-[11px] text-slate-400">{t('adminReferrals.purchaseSub')}</p>
          </div>
          <div className="text-[11px] font-mono text-slate-300">
            {t('adminReferrals.purchaseSummaryStats', {
              gross: formatMoney(Number(purchaseSummary.totalGrossCreditedUsdCents || 0), String(purchaseSummary.currency || accCurrency)),
              reversed: formatMoney(Number(purchaseSummary.totalReversedUsdCents || 0), String(purchaseSummary.currency || accCurrency)),
              blocked: purchaseSummary.blockedCount || 0,
            })}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2 pr-3">{t('adminReferrals.colPaymentRef')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colReferrer')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colReferredCust')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colPackage')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.colPaid')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.colComm10')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colWalletTxRef')}</th>
                <th className="py-2">{t('adminReferrals.colStatusNotes')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {purchaseCommissions.map((pc) => (
                <tr key={pc.id} className="hover:bg-slate-900/40 align-top">
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-300">
                    <div>{pc.provider_reference || pc.payment_id}</div>
                    <div className="text-[10px] text-slate-500">
                      {formatDateTime(pc.payment_confirmed_at || pc.created_at)}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3">
                    <div className="font-semibold text-white">
                      {pc.referrer_type === 'CLIENT'
                        ? pc.referrer_business_name || pc.referrer_email
                        : `${pc.referrer_first_name || ''} ${pc.referrer_last_name || ''}`.trim() || pc.referrer_email}
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono">{pc.referrer_email}</div>
                  </td>
                  <td className="py-2.5 pr-3">
                    <div className="text-slate-200">
                      {pc.referred_type === 'CLIENT'
                        ? pc.referred_business_name || pc.referred_email
                        : `${pc.referred_first_name || ''} ${pc.referred_last_name || ''}`.trim() || pc.referred_email}
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono">{pc.referred_email}</div>
                  </td>
                  <td className="py-2.5 pr-3 text-slate-300">{pc.package_name}</td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-300">
                    {formatMoney(Number(pc.payment_amount), pc.payment_currency || 'USD')}
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums font-bold text-emerald-300">
                    {formatMoney(Number(pc.commission_amount), pc.commission_currency || 'USD')}
                  </td>
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-amber-300">
                    <div>{pc.wallet_transaction_reference || '—'}</div>
                    {pc.reversal_wallet_transaction_reference && (
                      <div className="text-[10px] text-purple-300">
                        {t('adminReferrals.revPrefix', { ref: pc.reversal_wallet_transaction_reference })}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 space-y-1">
                    <span
                      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold font-mono ${
                        ADMIN_STATUS_STYLE[pc.status] || 'text-slate-300 border-slate-700 bg-slate-900'
                      }`}
                    >
                      {tStatus(pc.status)}
                    </span>
                    {(pc.reversal_reason || pc.notes) && (
                      <div className="text-[10px] text-slate-400 max-w-xs leading-snug">
                        {pc.reversal_reason || pc.notes}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {purchaseCommissions.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-slate-500">
                    {t('adminReferrals.purchaseEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 4b. REVERSAL_PENDING Finance Admin Resolution Queue */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-amber-500/30 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400" />
              <span>{t('adminReferrals.revPendingTitle')}</span>
            </h3>
            <p className="text-[11px] text-slate-400">{t('adminReferrals.revPendingSub')}</p>
          </div>
          <div className="text-[11px] font-mono text-slate-300">
            {t('adminReferrals.revPendingStats', {
              count: reversalPendingSummary.totalPendingCount || 0,
              exposure: formatMoney(
                Number(reversalPendingSummary.totalPendingCommissionUsdCents || 0),
                String(reversalPendingSummary.currency || accCurrency)
              ),
              shortfall: formatMoney(
                Number(reversalPendingSummary.totalShortfallUsdCents || 0),
                String(reversalPendingSummary.currency || accCurrency)
              ),
            })}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2 pr-3">{t('adminReferrals.colPayComm')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colReferrer')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.colRequired')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.colWalletBal')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.colShortfall')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.colReconStatus')}</th>
                <th className="py-2 text-right">{t('adminReferrals.colFinanceActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {reversalPendingCases.map((rc) => (
                <tr key={rc.id} className="hover:bg-slate-900/40 align-top">
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-slate-300">
                    <div>{rc.provider_reference || rc.payment_id}</div>
                    <div className="text-[10px] text-slate-400">
                      {t('adminReferrals.origPaidLine', {
                        amount: formatMoney(Number(rc.orig_payment_amount || rc.payment_amount), rc.payment_currency || 'USD'),
                        status: tStatus(rc.orig_payment_status),
                      })}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      {t('adminReferrals.origTxLine', { tx: rc.wallet_transaction_reference || rc.wallet_transaction_id || '—' })}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3">
                    <div className="font-semibold text-white">
                      {rc.referrer_type === 'CLIENT'
                        ? rc.referrer_business_name || rc.referrer_email
                        : `${rc.referrer_first_name || ''} ${rc.referrer_last_name || ''}`.trim() || rc.referrer_email}
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono">{rc.referrer_email}</div>
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums font-bold text-amber-300">
                    {formatMoney(Number(rc.requiredAmount || 0), rc.commission_currency || 'USD')}
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums text-slate-200">
                    <div>{formatMoney(Number(rc.availableBalance || 0), rc.wallet_currency || 'USD')}</div>
                    <div className={`text-[10px] ${rc.isWalletFrozen ? 'text-red-300' : 'text-slate-500'}`}>
                      {tStatus(rc.wallet_status || 'ACTIVE')}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 text-right font-mono tabular-nums font-bold text-red-300">
                    {formatMoney(Number(rc.shortfallUsdCents || 0), rc.commission_currency || 'USD')}
                  </td>
                  <td className="py-2.5 pr-3 space-y-1">
                    <span className="inline-block px-2 py-0.5 rounded border border-amber-700/60 bg-amber-950/40 text-amber-300 text-[10px] font-mono font-semibold">
                      {tStatus(rc.reconciliationStatus)}
                    </span>
                    {rc.pendingAdjustmentRequest && (
                      <div className="text-[10px] font-mono text-sky-300">
                        {t('adminReferrals.pendingReqLine', {
                          ref: rc.pendingAdjustmentRequest.request_reference,
                          email: rc.pendingAdjustmentRequest.requested_by_email || rc.pendingAdjustmentRequest.requested_by,
                        })}
                      </div>
                    )}
                    {rc.reversal_reason && (
                      <div className="text-[10px] text-slate-400 max-w-xs leading-snug">{rc.reversal_reason}</div>
                    )}
                  </td>
                  <td className="py-2.5 text-right">
                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleRecheckReversal(rc.id)}
                        className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-slate-200"
                      >
                        {t('adminReferrals.recheckBtn')}
                      </button>
                      {!rc.pendingAdjustmentRequest && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            setReversalTarget({ commissionCase: rc, action: 'COLLECT_DEBIT' });
                            setReversalNotes('');
                          }}
                          className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-[11px] font-semibold text-amber-300"
                        >
                          {rc.requiresDualApproval ? t('adminReferrals.queueRevDebitBtn') : t('adminReferrals.execRevDebitBtn')}
                        </button>
                      )}
                      {rc.pendingAdjustmentRequest && (
                        <>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setReversalTarget({ commissionCase: rc, action: 'APPROVE_DUAL_REVERSAL' });
                              setReversalNotes('');
                            }}
                            className="px-2.5 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-[11px] font-semibold text-emerald-300"
                          >
                            {t('adminReferrals.approveRevBtn')}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              setReversalTarget({ commissionCase: rc, action: 'REJECT_DUAL_REVERSAL' });
                              setReversalNotes('');
                            }}
                            className="px-2.5 py-1 rounded bg-red-950/50 hover:bg-red-900/60 border border-red-800/60 text-[11px] font-semibold text-red-300"
                          >
                            {t('adminReferrals.rejectReqBtn')}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {reversalPendingCases.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-5 text-center text-slate-500">
                    {t('adminReferrals.revPendingEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 5. Marketing Budget Ledger Log */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          <span>{t('adminReferrals.ledgerTitle')}</span>
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs font-mono">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px] font-sans">
                <th className="py-2 pr-3">{t('adminReferrals.ledgerColRef')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.ledgerColType')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.ledgerColActor')}</th>
                <th className="py-2 pr-3">{t('adminReferrals.ledgerColReason')}</th>
                <th className="py-2 pr-3 text-right">{t('adminReferrals.ledgerColAmount')}</th>
                <th className="py-2 text-right">{t('adminReferrals.ledgerColAvailAfter')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {marketingTx.map((tx) => (
                <tr key={tx.id}>
                  <td className="py-2.5 pr-3 text-slate-300 text-[11px]">{tx.transaction_reference}</td>
                  <td className="py-2.5 pr-3 text-amber-300 text-[11px]">{tStatus(tx.transaction_type)}</td>
                  <td className="py-2.5 pr-3 text-slate-400 font-sans text-[11px]">{tx.actor_email || t('common.system')}</td>
                  <td className="py-2.5 pr-3 text-slate-300 font-sans text-[11px]">{tx.reason}</td>
                  <td className="py-2.5 pr-3 text-right tabular-nums text-white">
                    {formatMoney(Number(tx.amount), tx.currency || accCurrency)}
                  </td>
                  <td className="py-2.5 text-right tabular-nums text-slate-400">
                    {formatMoney(Number(tx.balance_after), tx.currency || accCurrency)}
                  </td>
                </tr>
              ))}
              {marketingTx.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500 font-sans">
                    {t('adminReferrals.ledgerEmpty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Preserved Historical Legacy Campaigns & Currency Evidence (Read-Only) */}
      {((data?.legacyCampaigns && data.legacyCampaigns.length > 0) ||
        (data?.legacyMarketingAccounts && data.legacyMarketingAccounts.length > 0)) && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-amber-500/30 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                <span>{t('adminReferrals.legacyCampaignsTitle')}</span>
              </h3>
              <p className="text-[11px] text-slate-400">{t('adminReferrals.legacyCampaignsSub')}</p>
            </div>
            <span className="self-start px-2.5 py-1 rounded border border-amber-500/40 bg-amber-950/40 text-[10px] font-mono font-bold text-amber-300">
              {t('adminReferrals.legacyReadOnlyBadge')}
            </span>
          </div>

          {data?.legacyCampaigns && data.legacyCampaigns.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs font-mono">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px] font-sans">
                    <th className="py-2 pr-3">ID</th>
                    <th className="py-2 pr-3">Currency</th>
                    <th className="py-2 pr-3">Bonus</th>
                    <th className="py-2 pr-3">Review Status</th>
                    <th className="py-2">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {data.legacyCampaigns.map((lc: any) => {
                    const lcCur = String(lc.currency || 'UNKNOWN').toUpperCase();
                    const lcBonus =
                      lcCur === 'USD'
                        ? formatMoney(Number(lc.bonusAmountUsdCents ?? 0), 'USD')
                        : lc.bonusAmountRwf !== null && lc.bonusAmountRwf !== undefined
                        ? `${Number(lc.bonusAmountRwf).toLocaleString()} ${lcCur}`
                        : '-';
                    return (
                      <tr key={lc.id}>
                        <td className="py-2 pr-3 text-slate-200">{lc.id}</td>
                        <td className="py-2 pr-3 text-amber-300 font-semibold">{lcCur}</td>
                        <td className="py-2 pr-3 text-slate-200 tabular-nums">{lcBonus}</td>
                        <td className="py-2 pr-3 text-slate-300">{lc.currencyReviewStatus || '-'}</td>
                        <td className="py-2 font-sans text-slate-400">{lc.currencyReviewNotes || lc.title || '-'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {data?.legacyMarketingAccounts && data.legacyMarketingAccounts.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              {data.legacyMarketingAccounts.map((lma: any) => (
                <div
                  key={lma.id}
                  className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-xs font-mono flex items-center justify-between"
                >
                  <div>
                    <div className="text-slate-200 font-semibold">{lma.id}</div>
                    <div className="text-[11px] text-slate-400">{String(lma.currency || 'LEGACY').toUpperCase()}</div>
                  </div>
                  <div className="text-right text-amber-300 tabular-nums">
                    {Number(lma.total_allocated_rwf || 0).toLocaleString()} {String(lma.currency || 'RWF').toUpperCase()}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Inline Decision Confirmation Dialog */}
      {decisionTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white font-display">
                {t('adminReferrals.decisionModalTitle', {
                  action: t(`adminReferrals.actionLabel.${decisionTarget.action}`),
                })}
              </h3>
              <button onClick={() => setDecisionTarget(null)} className="text-slate-400 hover:text-white text-xs">
                ✕
              </button>
            </div>

            <form onSubmit={handleExecuteDecision} className="space-y-4">
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs space-y-1">
                <div>
                  {t('adminReferrals.codeUsedLabel')}{' '}
                  <strong className="font-mono text-amber-300">{decisionTarget.referral.referral_code_used}</strong>
                </div>
                <div>
                  {t('adminReferrals.referredUserLabel')}{' '}
                  <strong className="text-white">{decisionTarget.referral.referred_email}</strong>
                </div>
                <div>
                  {t('adminReferrals.bonusAmountLabel')}{' '}
                  <strong className="font-mono tabular-nums text-emerald-300">
                    {(() => {
                      const dCurr = String(decisionTarget.referral.currency || '').trim().toUpperCase();
                      const dRev = String(decisionTarget.referral.currency_review_status || '').trim().toUpperCase();
                      const dLegacyAmt = Number(
                        decisionTarget.referral.legacy_display_amount ??
                          decisionTarget.referral.bonus_amount_rwf ??
                          decisionTarget.referral.reward_amount ??
                          0
                      );
                      if (
                        !dCurr ||
                        ['UNKNOWN', 'REQUIRES_REVIEW'].includes(dCurr) ||
                        ['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(dRev)
                      ) {
                        return t('adminReferrals.reviewRequiredCurrency', {
                          currency: tStatus(dRev === 'CONFLICT_REQUIRES_REVIEW' ? 'CONFLICT_REQUIRES_REVIEW' : dCurr || 'UNKNOWN'),
                        });
                      }
                      if (dCurr === 'RWF' || dCurr === 'CDF') {
                        return formatMoney(dLegacyAmt, dCurr);
                      }
                      return formatMoney(Number(decisionTarget.referral.bonus_amount_usd_cents ?? 0), dCurr || campaignCurrency);
                    })()}
                  </strong>
                </div>
              </div>

              {decisionTarget.action === 'PAY' && (
                <div className="space-y-3">
                  <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-700/40 text-[11px] text-amber-200 leading-snug">
                    {t('adminReferrals.manualPayNotice')}
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        {t('adminReferrals.payMethodLabel')}
                      </label>
                      <select
                        required
                        value={paymentMethod}
                        onChange={(e) => setPaymentMethod(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white"
                      >
                        {MANUAL_PAYMENT_METHODS.map((code) => (
                          <option key={code} value={code}>
                            {t(`adminReferrals.payMethod.${code}`)}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1">
                        {t('adminReferrals.payDateLabel')}
                      </label>
                      <input
                        type="date"
                        required
                        value={paymentDate}
                        onChange={(e) => setPaymentDate(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">
                      {t('adminReferrals.payTxRefLabel')}
                    </label>
                    <input
                      type="text"
                      required
                      minLength={4}
                      value={payoutRef}
                      onChange={(e) => setPayoutRef(e.target.value)}
                      placeholder={t('adminReferrals.payTxPlaceholder')}
                      className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white font-mono"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {decisionTarget.action === 'PAY'
                    ? t('adminReferrals.payNotesLabel')
                    : t('adminReferrals.auditNotesLabel', {
                        req: ['REJECT', 'CLEAR_FLAG'].includes(decisionTarget.action)
                          ? t('adminReferrals.reqLabel')
                          : t('adminReferrals.optLabel'),
                      })}
                </label>
                <textarea
                  rows={3}
                  required={['PAY', 'REJECT', 'CLEAR_FLAG'].includes(decisionTarget.action)}
                  minLength={['PAY', 'REJECT', 'CLEAR_FLAG'].includes(decisionTarget.action) ? 3 : 0}
                  value={decisionNotes}
                  onChange={(e) => setDecisionNotes(e.target.value)}
                  placeholder={
                    decisionTarget.action === 'PAY'
                      ? t('adminReferrals.payNotesPlaceholder')
                      : t('adminReferrals.govNotesPlaceholder')
                  }
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white"
                />
              </div>

              {decisionTarget.action === 'PAY' && (
                <label className="flex items-start gap-2 text-xs text-slate-200 cursor-pointer p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                  <input
                    type="checkbox"
                    required
                    checked={paymentConfirmed}
                    onChange={(e) => setPaymentConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-slate-600 bg-slate-950 text-amber-400"
                  />
                  <span>{t('adminReferrals.payConfirmCheckbox')}</span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setDecisionTarget(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-lg"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving || (decisionTarget.action === 'PAY' && !paymentConfirmed)}
                  className={`px-4 py-2 text-xs font-bold rounded-lg flex items-center gap-1.5 disabled:opacity-50 ${
                    decisionTarget.action === 'REJECT'
                      ? 'bg-red-600 hover:bg-red-500 text-white'
                      : 'bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950'
                  }`}
                >
                  {decisionTarget.action === 'REJECT' ? <XCircle className="w-3.5 h-3.5" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                  <span>
                    {saving
                      ? t('adminReferrals.applyingBtn')
                      : decisionTarget.action === 'PAY'
                      ? t('adminReferrals.confirmPaySettledBtn')
                      : t('adminReferrals.confirmActionBtn', {
                          action: t(`adminReferrals.actionLabel.${decisionTarget.action}`),
                        })}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Inline REVERSAL_PENDING Resolution Modal */}
      {reversalTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white font-display">
                {t('adminReferrals.revModalTitle', {
                  action: t(`adminReferrals.actionLabel.${reversalTarget.action}`),
                })}
              </h3>
              <button onClick={() => setReversalTarget(null)} className="text-slate-400 hover:text-white text-xs">
                ✕
              </button>
            </div>

            <form onSubmit={handleResolveReversal} className="space-y-4">
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs space-y-1">
                <div>
                  {t('adminReferrals.referrerLabel')}{' '}
                  <strong className="text-white">{reversalTarget.commissionCase.referrer_email}</strong>
                </div>
                <div>
                  {t('adminReferrals.requiredRecoveryLabel')}{' '}
                  <strong className="font-mono text-amber-300">
                    {formatMoney(Number(reversalTarget.commissionCase.requiredAmount || 0), reversalTarget.commissionCase.commission_currency || 'USD')}
                  </strong>
                </div>
                <div>
                  {t('adminReferrals.currentBalLabel')}{' '}
                  <strong className="font-mono text-white">
                    {formatMoney(
                      Number(reversalTarget.commissionCase.availableBalance || 0),
                      reversalTarget.commissionCase.wallet_currency || 'USD'
                    )}
                  </strong>{' '}
                  ({tStatus(reversalTarget.commissionCase.wallet_status || 'ACTIVE')})
                </div>
                <div>
                  {t('adminReferrals.shortfallLabel')}{' '}
                  <strong className="font-mono text-red-300">
                    {formatMoney(Number(reversalTarget.commissionCase.shortfallUsdCents || 0), reversalTarget.commissionCase.commission_currency || 'USD')}
                  </strong>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {t('adminReferrals.financeNotesLabel')}
                </label>
                <textarea
                  rows={3}
                  required
                  minLength={3}
                  value={reversalNotes}
                  onChange={(e) => setReversalNotes(e.target.value)}
                  placeholder={t('adminReferrals.financeNotesPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setReversalTarget(null)}
                  className="px-4 py-2 text-xs text-slate-300 hover:bg-slate-800 rounded-lg"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className={`px-4 py-2 text-xs font-bold rounded-lg flex items-center gap-1.5 disabled:opacity-50 ${
                    reversalTarget.action === 'REJECT_DUAL_REVERSAL'
                      ? 'bg-red-600 hover:bg-red-500 text-white'
                      : 'bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950'
                  }`}
                >
                  {reversalTarget.action === 'REJECT_DUAL_REVERSAL' ? (
                    <XCircle className="w-3.5 h-3.5" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {saving
                      ? t('adminReferrals.processingBtn')
                      : t('adminReferrals.confirmActionBtn', {
                          action: t(`adminReferrals.actionLabel.${reversalTarget.action}`),
                        })}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
