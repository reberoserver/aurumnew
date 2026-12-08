import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { AnalyticsRangeParams, MemberAnalyticsResponse } from '../../types.ts';
import { ChartDateFilter } from './ChartDateFilter.tsx';
import { FinancialKpiCard } from './FinancialKpiCard.tsx';
import { RevenueTrendChart } from './RevenueTrendChart.tsx';
import { WalletCashFlowChart } from './WalletCashFlowChart.tsx';
import { WalletDistributionChart } from './WalletDistributionChart.tsx';
import {
  Activity,
  ArrowDownRight,
  Award,
  CheckCircle2,
  Clock,
  Gift,
  Lock,
  Wallet,
} from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';
import { formatCurrencyValueOnly } from '../../config/market.ts';

interface MemberAnalyticsSectionProps {
  refreshTrigger?: number;
}

export const MemberAnalyticsSection: React.FC<MemberAnalyticsSectionProps> = ({ refreshTrigger = 0 }) => {
  const { t, language, formatMoney, formatNumber } = useLanguage();
  const [rangeParams, setRangeParams] = useState<AnalyticsRangeParams>({ range: '30d' });
  const [data, setData] = useState<MemberAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [animationKey, setAnimationKey] = useState(1);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getMemberAnalytics(rangeParams);
      setData(res);
      setAnimationKey((k) => k + 1);
    } catch (err: any) {
      setError(err.message || t('analytics.member.loadError'));
    } finally {
      setLoading(false);
    }
  }, [rangeParams, language, t]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics, refreshTrigger]);

  const kpis = data?.kpis;
  const activity = data?.activitySummary;
  const cur = data?.currency || 'USD';
  const unitLabel = cur === 'CDF' ? 'FC' : cur;

  return (
    <section aria-label={t('analytics.member.sectionAria')} className="space-y-6">
      <div className="p-5 sm:p-6 rounded-2xl bg-gradient-to-br from-[#111a2c] via-[#101827] to-[#0b111d] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#e7c985]">
            <Activity className="w-4 h-4 text-[#d6b36a]" />
            <span>{t('analytics.member.eyebrow')}</span>
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white font-display">
            {t('analytics.member.headline')}
          </h2>
          <p className="text-xs text-slate-400">{t('analytics.member.subheadline')}</p>
        </div>

        <ChartDateFilter
          value={rangeParams}
          startDateDisplay={data?.startDate}
          endDateDisplay={data?.endDate}
          loading={loading}
          onChange={setRangeParams}
          onReplay={() => setAnimationKey((k) => k + 1)}
        />
      </div>

      {/* 6 Personal KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <FinancialKpiCard
          label={t('analytics.member.kpi.availableTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.availableBalanceRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.availableSub')}
          tone="emerald"
          icon={Wallet}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.member.kpi.pendingTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.pendingEarningsRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.pendingSub')}
          tone="amber"
          icon={Clock}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.member.kpi.reservedTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.reservedForWithdrawalRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.reservedSub')}
          tone="blue"
          icon={Lock}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.member.kpi.lifetimeTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.approvedLifetimeEarningsRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.lifetimeSub')}
          periodDeltaText={
            kpis
              ? t('analytics.member.kpi.lifetimeDelta', {
                  tasks: formatMoney(kpis.approvedTaskEarningsRwf, cur),
                  referrals: formatMoney(kpis.referralCommissionsRwf, cur),
                })
              : undefined
          }
          tone="gold"
          icon={Award}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.member.kpi.withdrawnTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalWithdrawnRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.withdrawnSub')}
          periodDeltaText={
            kpis && kpis.membershipPaymentsTotalRwf > 0
              ? t('analytics.member.kpi.subsPaidDelta', {
                  amount: formatMoney(kpis.membershipPaymentsTotalRwf, cur),
                })
              : undefined
          }
          tone="slate"
          icon={ArrowDownRight}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.member.kpi.promoTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.promotionalCreditsBalanceRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.member.kpi.promoSub')}
          tone="purple"
          icon={Gift}
          loading={loading && !data}
        />
      </div>

      {/* Personal Earnings Graph */}
      <RevenueTrendChart
        title={t('analytics.member.chart.earningsTitle')}
        subtitle={t('analytics.member.chart.earningsSub')}
        data={data?.earningsSeries || []}
        currency={cur}
        series={[
          {
            key: 'totalEarnedRwf',
            label: t('analytics.member.series.totalEarned'),
            color: '#e7c985',
            isPrimary: true,
            gradientStartOpacity: 0.28,
          },
          {
            key: 'taskRewardsRwf',
            label: t('analytics.member.series.taskRewards'),
            color: '#10b981',
            gradientStartOpacity: 0.16,
          },
          {
            key: 'referralCommissionsRwf',
            label: t('analytics.member.series.referralComms'),
            color: '#38bdf8',
            gradientStartOpacity: 0.14,
          },
        ]}
        animationKey={animationKey}
        loading={loading && !data}
        error={error}
        onRetry={loadAnalytics}
        emptyMessage={t('analytics.member.chart.earningsEmpty')}
      />

      {/* Wallet Activity Grouped Bars + Wallet Distribution Donut */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-7">
          <WalletCashFlowChart
            title={t('analytics.member.chart.walletFlowTitle')}
            subtitle={t('analytics.member.chart.walletFlowSub')}
            currency={cur}
            data={data?.walletActivitySeries || []}
            series={[
              {
                key: 'creditsRwf',
                countKey: 'creditsCount',
                label: t('analytics.admin.series.verifiedCredits'),
                color: '#10b981',
                totalAmountRwf: data?.walletActivityTotals.credits.amountRwf || 0,
                totalTxCount: data?.walletActivityTotals.credits.txCount || 0,
              },
              {
                key: 'completedWithdrawalsRwf',
                countKey: 'completedWithdrawalsCount',
                label: t('analytics.admin.series.completedPayouts'),
                color: '#38bdf8',
                totalAmountRwf: data?.walletActivityTotals.completedWithdrawals.amountRwf || 0,
                totalTxCount: data?.walletActivityTotals.completedWithdrawals.txCount || 0,
              },
              {
                key: 'refundsRwf',
                countKey: 'refundsCount',
                label: t('analytics.member.series.refundsAdjustments'),
                color: '#a855f7',
                totalAmountRwf:
                  (data?.walletActivityTotals.refunds.amountRwf || 0) +
                  (data?.walletActivityTotals.adjustments.amountRwf || 0) +
                  (data?.walletActivityTotals.reversals.amountRwf || 0),
                totalTxCount:
                  (data?.walletActivityTotals.refunds.txCount || 0) +
                  (data?.walletActivityTotals.adjustments.txCount || 0) +
                  (data?.walletActivityTotals.reversals.txCount || 0),
              },
              {
                key: 'promotionalCreditsRwf',
                countKey: 'promotionalCreditsCount',
                label: t('analytics.series.promo'),
                color: '#d6b36a',
                totalAmountRwf: data?.walletActivityTotals.promotionalCredits.amountRwf || 0,
                totalTxCount: data?.walletActivityTotals.promotionalCredits.txCount || 0,
                note: t('analytics.admin.nonWithdrawable'),
              },
            ]}
            animationKey={animationKey}
            loading={loading && !data}
          />
        </div>

        <div className="xl:col-span-5">
          <WalletDistributionChart
            title={t('analytics.member.chart.walletDistTitle')}
            subtitle={t('analytics.member.chart.walletDistSub')}
            totalRwf={data?.walletDistribution.totalRwf || 0}
            currency={cur}
            centerLabel={t('analytics.member.chart.walletDistCenter')}
            segments={data?.walletDistribution.segments || []}
            animationKey={animationKey}
            loading={loading && !data}
          />
        </div>
      </div>

      {/* 12-Month Earnings Trajectory + Task & Referral Summary */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-8">
          <RevenueTrendChart
            title={t('analytics.member.chart.trajectoryTitle')}
            subtitle={t('analytics.member.chart.trajectorySub')}
            data={data?.monthlyEarningsSeries || []}
            currency={cur}
            series={[
              {
                key: 'totalEarnedRwf',
                label: t('analytics.member.series.monthlyEarned'),
                color: '#10b981',
                isPrimary: true,
                gradientStartOpacity: 0.25,
              },
              {
                key: 'referralCommissionsRwf',
                label: t('analytics.member.series.referralBonuses'),
                color: '#e7c985',
                gradientStartOpacity: 0.14,
              },
            ]}
            animationKey={animationKey}
            loading={loading && !data}
            height={240}
            emptyMessage={t('analytics.member.chart.trajectoryEmpty')}
          />
        </div>

        <div className="xl:col-span-4 p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="border-b border-slate-800/80 pb-3.5">
            <h3 className="text-sm sm:text-base font-bold text-white font-display flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              <span>{t('analytics.member.activityTitle')}</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">{t('analytics.member.activitySub')}</p>
          </div>

          <div className="space-y-2.5 text-xs">
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 flex items-center justify-between">
              <span className="text-slate-300">{t('analytics.member.activeCompletedAssignments')}</span>
              <span className="font-mono font-bold text-white tabular-nums">
                {t('analytics.member.activeDoneCount', {
                  active: formatNumber(activity?.activeAssignments || 0),
                  done: formatNumber(activity?.completedAssignments || 0),
                })}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 flex items-center justify-between">
              <span className="text-slate-300">{t('analytics.member.approvedQaSubmissions')}</span>
              <span className="font-mono font-bold text-emerald-400 tabular-nums">
                {formatNumber(activity?.approvedSubmissions || 0)} / {formatNumber(activity?.totalSubmissions || 0)}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 flex items-center justify-between">
              <span className="text-slate-300">{t('analytics.member.pendingQaReview')}</span>
              <span className="font-mono font-bold text-amber-300 tabular-nums">
                {formatNumber(activity?.pendingSubmissions || 0)}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 flex items-center justify-between">
              <span className="text-slate-300">{t('analytics.member.rejectedSubmissions')}</span>
              <span className="font-mono font-bold text-red-400 tabular-nums">
                {formatNumber(activity?.rejectedSubmissions || 0)}
              </span>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 flex items-center justify-between">
              <span className="text-slate-300">{t('analytics.member.referralsPaidTotal')}</span>
              <span className="font-mono font-bold text-sky-400 tabular-nums">
                {formatNumber(activity?.paidReferrals || 0)} / {formatNumber(activity?.totalReferrals || 0)}
              </span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
