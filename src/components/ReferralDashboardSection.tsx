import React, { useEffect, useState } from 'react';
import { ReferralMeResponse } from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  Copy,
  Check,
  Users,
  ShieldCheck,
  AlertTriangle,
  RefreshCw,
  Gift,
  Clock,
  CheckCircle2,
  XCircle,
} from 'lucide-react';

interface ReferralDashboardSectionProps {
  onBanner?: (msg: { type: 'success' | 'error' | 'info'; text: string }) => void;
}

const STATUS_STYLE_MAP: Record<string, string> = {
  REGISTERED: 'text-slate-300 border-slate-700 bg-slate-900',
  PENDING_QUALIFICATION: 'text-slate-300 border-slate-700 bg-slate-900',
  QUALIFYING_TASK_COMPLETED: 'text-sky-300 border-sky-700/60 bg-sky-950/40',
  ELIGIBLE: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  PENDING_BUDGET: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  PENDING_ADMIN_REVIEW: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
  PENDING_APPROVAL: 'text-amber-300 border-amber-700/60 bg-amber-950/40',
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

export const ReferralDashboardSection: React.FC<ReferralDashboardSectionProps> = ({ onBanner }) => {
  const { t, language, formatMoney, formatDate, formatDateTime, formatNumber, tStatus } = useLanguage();
  const [data, setData] = useState<ReferralMeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'CODE' | 'LINK' | null>(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getMyReferrals();
      setData(res);
    } catch (err: any) {
      setError(err.message || t('referrals.unavailable'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [language]);

  const handleCopy = async (text: string, field: 'CODE' | 'LINK') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 2000);
      if (onBanner) {
        onBanner({
          type: 'success',
          text: field === 'CODE' ? t('referrals.codeCopiedToast') : t('referrals.linkCopiedToast'),
        });
      }
    } catch {
      if (onBanner) {
        onBanner({ type: 'info', text: t('referrals.copyManually', { text }) });
      }
    }
  };

  if (loading && !data) {
    return (
      <div className="p-8 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400">
        {t('referrals.loading')}
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-6 rounded-2xl bg-red-950/40 border border-red-800 text-xs text-red-200 flex items-center justify-between gap-4">
        <span>{error}</span>
        <button
          onClick={loadData}
          className="px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 hover:bg-slate-800"
        >
          {t('referrals.retry')}
        </button>
      </div>
    );
  }

  if (!data) return null;

  const {
    eligible,
    ineligibleReason,
    referralCode,
    referralLink,
    campaign,
    purchaseCommissionStats,
    purchaseCommissions = [],
    stats,
    referrals,
    rewardTransactions,
  } = data;

  const walletCurrency =
    (purchaseCommissionStats as any)?.currency ||
    purchaseCommissions?.[0]?.commission_currency ||
    'USD';
  const campaignCurrency = (campaign as any)?.currency || walletCurrency || 'USD';

  return (
    <div className="space-y-6">
      {/* Header & Code Share Panel */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs text-amber-400 font-semibold uppercase tracking-wider">
              <Gift className="w-4 h-4" />
              <span>{t('referrals.eyebrow')}</span>
            </div>
            <h2 className="text-lg font-bold text-white font-display">
              {campaign?.name || t('referrals.campaignDefaultTitle')}
            </h2>
            <p className="text-xs text-slate-400 max-w-2xl leading-relaxed">
              {t('referrals.programLead', {
                bonus: formatMoney(campaign?.bonusAmountUsdCents || 0, campaignCurrency),
              })}
            </p>
          </div>
          <button
            onClick={loadData}
            disabled={loading}
            className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-slate-300 flex items-center gap-1.5 self-start shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{t('common.refresh')}</span>
          </button>
        </div>

        {!eligible ? (
          <div className="p-4 rounded-xl bg-amber-950/30 border border-amber-800/60 flex items-start gap-3 text-xs text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold text-amber-300">{t('referrals.lockedTitle')}</div>
              <p className="text-slate-300 leading-relaxed">
                {ineligibleReason || t('referrals.lockedDefaultReason')}
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
              <div className="text-[11px] text-slate-400 font-medium">{t('referrals.yourCodeLabel')}</div>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-base font-bold text-amber-300 tracking-wider select-all">
                  {referralCode}
                </span>
                <button
                  type="button"
                  onClick={() => referralCode && handleCopy(referralCode, 'CODE')}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 flex items-center gap-1.5 shrink-0"
                >
                  {copiedField === 'CODE' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedField === 'CODE' ? t('referrals.copiedCodeBtn') : t('referrals.copyCodeBtn')}</span>
                </button>
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
              <div className="text-[11px] text-slate-400 font-medium">{t('referrals.shareLinkCardLabel')}</div>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs text-slate-200 truncate select-all">
                  {referralLink}
                </span>
                <button
                  type="button"
                  onClick={() => referralLink && handleCopy(referralLink, 'LINK')}
                  className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-xs font-semibold text-amber-300 flex items-center gap-1.5 shrink-0"
                >
                  {copiedField === 'LINK' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedField === 'LINK' ? t('referrals.copiedLinkBtn') : t('referrals.copyLinkBtn')}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1 pt-2 border-t border-slate-800/80">
          <span>{t('referrals.policyDirect')}</span>
          <span>·</span>
          <span className="text-emerald-300 font-semibold">{t('referrals.policyRate')}</span>
          <span>·</span>
          <span>
            {t('referrals.policyStatus')} {campaign?.isActive ? t('referrals.policyActive') : t('referrals.policyPaused')}
          </span>
          {campaign?.maxBonusesPerReferrer ? (
            <>
              <span>·</span>
              <span>{t('referrals.policyCap', { cap: formatNumber(campaign.maxBonusesPerReferrer) })}</span>
            </>
          ) : null}
        </div>
      </div>

      {/* 10% Instant Purchase Commission Summary Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl bg-[#101827] border border-emerald-600/30 space-y-1">
          <div className="text-[11px] text-emerald-300 font-medium">{t('referrals.pc.netTitle')}</div>
          <div className="text-xl font-bold text-emerald-300 font-mono tabular-nums">
            {formatMoney(purchaseCommissionStats?.netEarnedUsdCents ?? 0, walletCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">
            {t('referrals.pc.netSub', {
              credited: formatNumber(purchaseCommissionStats?.creditedCount ?? 0),
              reversed: formatNumber(purchaseCommissionStats?.reversedCount ?? 0),
            })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.pc.grossTitle')}</div>
          <div className="text-xl font-bold text-white font-mono tabular-nums">
            {formatMoney(purchaseCommissionStats?.totalGrossCreditedUsdCents ?? 0, walletCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">{t('referrals.pc.grossSub')}</div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.pc.reversedTitle')}</div>
          <div className="text-xl font-bold text-purple-300 font-mono tabular-nums">
            {formatMoney(purchaseCommissionStats?.totalReversedUsdCents ?? 0, walletCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('referrals.pc.reversedSub', {
              blocked: formatNumber(purchaseCommissionStats?.blockedCount ?? 0),
              pending: formatNumber(purchaseCommissionStats?.reversalPendingCount ?? 0),
            })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-amber-500/30 space-y-1">
          <div className="text-[11px] text-amber-300 font-medium">{t('referrals.pc.walletTitle')}</div>
          <div className="text-xl font-bold text-amber-300 font-mono tabular-nums">
            {formatMoney(purchaseCommissionStats?.currentWalletAvailableUsdCents ?? 0, walletCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">{t('referrals.pc.walletSub')}</div>
        </div>
      </div>

      {/* Summary KPI Row */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-4">
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.total')}</div>
          <div className="text-xl font-bold text-white font-mono tabular-nums">{formatNumber(stats.totalReferrals)}</div>
          <div className="text-[10px] text-slate-500">
            {t('referrals.summary.totalSub', {
              members: formatNumber(stats.referredMembersCount ?? 0),
              clients: formatNumber(stats.referredClientsCount ?? 0),
            })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.pending')}</div>
          <div className="text-xl font-bold text-amber-300 font-mono tabular-nums">{formatNumber(stats.pendingReferrals)}</div>
          <div className="text-[10px] text-slate-500">{t('referrals.summary.pendingSub')}</div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.qualified')}</div>
          <div className="text-xl font-bold text-sky-400 font-mono tabular-nums">{formatNumber(stats.qualifiedReferrals)}</div>
          <div className="text-[10px] text-slate-500">{t('referrals.summary.qualifiedSub')}</div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.pendingBudget')}</div>
          <div className="text-xl font-bold text-amber-200 font-mono tabular-nums">
            {formatMoney(stats.pendingBudgetRewardsUsdCents ?? 0, campaignCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('referrals.summary.pendingBudgetSub', { count: formatNumber(stats.pendingBudgetRewardsCount ?? 0) })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.approvedUnpaid')}</div>
          <div className="text-xl font-bold text-emerald-300 font-mono tabular-nums">
            {formatMoney(stats.approvedBonusesUsdCents, campaignCurrency)}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('referrals.summary.approvedUnpaidSub', { count: formatNumber(stats.approvedBonusesCount) })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400 font-medium">{t('referrals.summary.paidBonuses')}</div>
          <div className="text-xl font-bold text-emerald-400 font-mono tabular-nums">
            {formatMoney(stats.paidBonusesUsdCents, campaignCurrency)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono tabular-nums">
            {t('referrals.summary.confirmedTotal', {
              amount: formatMoney(stats.totalConfirmedBonusesUsdCents ?? stats.approvedBonusesUsdCents + stats.paidBonusesUsdCents, campaignCurrency),
            })}
          </div>
        </div>
      </div>

      {/* Referrals Table */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
              <Users className="w-4 h-4 text-amber-400" />
              <span>{t('referrals.attributedTitle')}</span>
            </h3>
            <p className="text-[11px] text-slate-400">
              {t('referrals.attributedSubtitle')}
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2.5 pr-4">{t('referrals.th.account')}</th>
                <th className="py-2.5 pr-4">{t('referrals.th.accountType')}</th>
                <th className="py-2.5 pr-4">{t('referrals.th.registered')}</th>
                <th className="py-2.5 pr-4">{t('referrals.th.milestone')}</th>
                <th className="py-2.5 pr-4">{t('common.status')}</th>
                <th className="py-2.5 text-right">{t('referrals.th.fixedBonus')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {referrals.map((r) => (
                <tr key={r.id} className="hover:bg-slate-900/40">
                  <td className="py-3 pr-4">
                    <div className="font-semibold text-white">{r.referred_display_name || t('referrals.defaultUser')}</div>
                    <div className="text-[11px] text-slate-400 font-mono">{r.referred_email_masked}</div>
                  </td>
                  <td className="py-3 pr-4 text-slate-300">
                    {r.referred_type === 'CLIENT'
                      ? `${t('role.ROLE_CLIENT')} (${r.referred_client_type || 'BUSINESS'})`
                      : t('role.ROLE_MEMBER')}
                  </td>
                  <td className="py-3 pr-4 text-slate-400 font-mono text-[11px]">
                    {formatDate(r.created_at)}
                  </td>
                  <td className="py-3 pr-4 font-mono tabular-nums text-[11px] text-slate-300">
                    {r.referred_type === 'CLIENT' && r.milestone_summary ? (
                      <div className="space-y-0.5 font-sans">
                        <div>
                          {r.milestone_summary.verifiedActive ? t('referrals.milestone.verified') : t('referrals.milestone.unverified')} ·{' '}
                          {r.milestone_summary.depositConfirmed ? t('referrals.milestone.depositYes') : t('referrals.milestone.depositNo')}
                        </div>
                        <div>
                          {r.milestone_summary.taskApproved
                            ? t('referrals.milestone.taskApproved')
                            : r.milestone_summary.taskSubmitted
                            ? t('referrals.milestone.taskSubmitted')
                            : r.milestone_summary.taskCreated
                            ? t('referrals.milestone.taskCreated')
                            : t('referrals.milestone.taskNone')}
                        </div>
                      </div>
                    ) : (
                      <span className="font-sans">{t('referrals.qualifyingTasks', { count: formatNumber(r.qualifying_tasks_completed) })}</span>
                    )}
                  </td>
                  <td className="py-3 pr-4">
                    <span
                      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold ${
                        STATUS_STYLE_MAP[r.workflow_stage || r.status] ||
                        STATUS_STYLE_MAP[r.status] ||
                        'text-slate-300 border-slate-700 bg-slate-900'
                      }`}
                    >
                      {tStatus(r.workflow_stage || r.status)}
                    </span>
                  </td>
                  <td className="py-3 text-right font-mono tabular-nums font-bold text-slate-200">
                    {(() => {
                      const rowCurrency = String(r.currency || '').trim().toUpperCase();
                      const revStatus = String(r.currency_review_status || '').trim().toUpperCase();
                      if (
                        !rowCurrency ||
                        ['UNKNOWN', 'REQUIRES_REVIEW'].includes(rowCurrency) ||
                        ['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(revStatus)
                      ) {
                        return (
                          <span className="inline-block px-2 py-0.5 rounded border border-amber-500/40 bg-amber-950/40 text-[10px] font-semibold text-amber-300">
                            {t('referrals.reviewRequiredCurrency', {
                              currency: tStatus(revStatus === 'CONFLICT_REQUIRES_REVIEW' ? 'CONFLICT_REQUIRES_REVIEW' : rowCurrency || 'UNKNOWN'),
                            })}
                          </span>
                        );
                      }
                      const rawAmt =
                        rowCurrency === 'RWF' || rowCurrency === 'CDF'
                          ? Number(r.legacy_display_amount ?? r.bonus_amount_rwf ?? r.reward_amount ?? 0)
                          : Number(r.bonus_amount_usd_cents ?? 0);
                      return rawAmt > 0 ? formatMoney(rawAmt, rowCurrency) : '—';
                    })()}
                  </td>
                </tr>
              ))}
              {referrals.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    {t('referrals.noReferralsYet')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 10% Purchase-Based Wallet Commission Ledger */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div>
          <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span>{t('referrals.pcSectionTitle')}</span>
          </h3>
          <p className="text-[11px] text-slate-400">
            {t('referrals.pcSectionDesc')}
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2.5 pr-4">{t('referrals.pc.thCustomer')}</th>
                <th className="py-2.5 pr-4">{t('referrals.pc.thPackage')}</th>
                <th className="py-2.5 pr-4 text-right">{t('referrals.pc.thPaid')}</th>
                <th className="py-2.5 pr-4 text-right">{t('referrals.pc.thRate')}</th>
                <th className="py-2.5 pr-4 text-right">{t('referrals.pc.thCommission')}</th>
                <th className="py-2.5 pr-4">{t('referrals.pc.thWalletTx')}</th>
                <th className="py-2.5">{t('common.status')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {purchaseCommissions.map((pc) => (
                <tr key={pc.id} className="hover:bg-slate-900/40">
                  <td className="py-3 pr-4">
                    <div className="font-semibold text-white">{pc.referred_display_name || t('referrals.defaultCustomer')}</div>
                    <div className="text-[11px] text-slate-400 font-mono">{pc.referred_email_masked}</div>
                  </td>
                  <td className="py-3 pr-4 text-slate-200">{pc.package_name}</td>
                  <td className="py-3 pr-4 text-right font-mono tabular-nums text-slate-300">
                    {formatMoney(Number(pc.payment_amount), pc.payment_currency)}
                  </td>
                  <td className="py-3 pr-4 text-right font-mono text-amber-300">
                    {pc.commission_rate_percent ?? 10}%
                  </td>
                  <td className="py-3 pr-4 text-right font-mono tabular-nums font-bold text-emerald-300">
                    +{formatMoney(Number(pc.commission_amount), pc.commission_currency)}
                  </td>
                  <td className="py-3 pr-4 font-mono text-[11px] text-slate-400">
                    <div>{pc.wallet_transaction_reference || pc.provider_reference || '—'}</div>
                    <div className="text-[10px] text-slate-500">
                      {formatDateTime(pc.payment_confirmed_at || pc.created_at)}
                    </div>
                  </td>
                  <td className="py-3">
                    <span
                      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold ${
                        STATUS_STYLE_MAP[pc.status] || 'text-slate-300 border-slate-700 bg-slate-900'
                      }`}
                    >
                      {tStatus(pc.status)}
                    </span>
                    {pc.reversal_reason && (
                      <div className="text-[10px] text-purple-300 mt-0.5 max-w-[180px] truncate" title={pc.reversal_reason}>
                        {pc.reversal_reason}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {purchaseCommissions.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500">
                    {t('referrals.noPurchaseCommissions')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Historical Marketing Referral Bonus Ledger */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div>
          <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-amber-400" />
            <span>{t('referrals.legacyTitle')}</span>
          </h3>
          <p className="text-[11px] text-slate-400">
            {t('referrals.legacyDesc')}
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2.5 pr-4">{t('referrals.th.rewardId')}</th>
                <th className="py-2.5 pr-4">{t('referrals.th.qualifiedDate')}</th>
                <th className="py-2.5 pr-4">{t('common.status')}</th>
                <th className="py-2.5 pr-4">{t('referrals.th.notes')}</th>
                <th className="py-2.5 text-right">{t('common.amount')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {rewardTransactions.map((rw) => (
                <tr key={rw.id} className="hover:bg-slate-900/40">
                  <td className="py-3 pr-4 font-mono text-[11px] text-slate-300">{rw.id}</td>
                  <td className="py-3 pr-4 font-mono text-[11px] text-slate-400">
                    {formatDate(rw.created_at)}
                  </td>
                  <td className="py-3 pr-4">
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold ${
                        STATUS_STYLE_MAP[rw.status] || 'text-slate-300 border-slate-700 bg-slate-900'
                      }`}
                    >
                      {rw.status === 'PAID' ? (
                        <CheckCircle2 className="w-3 h-3" />
                      ) : rw.status === 'REJECTED' ? (
                        <XCircle className="w-3 h-3" />
                      ) : (
                        <Clock className="w-3 h-3" />
                      )}
                      {tStatus(rw.status)}
                    </span>
                  </td>
                  <td className="py-3 pr-4 text-slate-400 text-[11px]">
                    {rw.payout_reference
                      ? t('referrals.settledVia', { method: rw.payment_method || 'MANUAL', ref: rw.payout_reference })
                      : rw.rejection_reason
                      ? rw.rejection_reason
                      : rw.status === 'PENDING_BUDGET'
                      ? t('referrals.notePendingBudget')
                      : rw.status === 'APPROVED'
                      ? t('referrals.noteApproved')
                      : t('referrals.notePendingReview')}
                  </td>
                  <td className="py-3 text-right font-mono tabular-nums font-bold text-amber-300">
                    {formatMoney(Number(rw.amount), rw.currency)}
                  </td>
                </tr>
              ))}
              {rewardTransactions.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    {t('referrals.noRewardsYet')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
