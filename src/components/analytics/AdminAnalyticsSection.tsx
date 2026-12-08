import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { AdminAnalyticsOverviewResponse, AnalyticsRangeParams } from '../../types.ts';
import { ChartDateFilter } from './ChartDateFilter.tsx';
import { FinancialKpiCard } from './FinancialKpiCard.tsx';
import { RevenueTrendChart } from './RevenueTrendChart.tsx';
import { WalletCashFlowChart } from './WalletCashFlowChart.tsx';
import { WalletDistributionChart } from './WalletDistributionChart.tsx';
import { MemberGrowthChart } from './MemberGrowthChart.tsx';
import { TaskMarketplaceAnalytics } from './TaskMarketplaceAnalytics.tsx';
import {
  Activity,
  ArrowDownRight,
  Building2,
  Clock,
  Coins,
  Landmark,
  ShieldCheck,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';
import { formatCurrencyValueOnly } from '../../config/market.ts';

interface AdminAnalyticsSectionProps {
  refreshTrigger?: number;
}

export const AdminAnalyticsSection: React.FC<AdminAnalyticsSectionProps> = ({ refreshTrigger = 0 }) => {
  const { t, language, formatMoney, formatNumber, formatDateTime } = useLanguage();
  const [rangeParams, setRangeParams] = useState<AnalyticsRangeParams>({ range: '30d' });
  const [data, setData] = useState<AdminAnalyticsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [animationKey, setAnimationKey] = useState(1);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getAdminAnalyticsOverview(rangeParams);
      setData(res);
      setAnimationKey((k) => k + 1);
    } catch (err: any) {
      setError(err.message || t('analytics.admin.loadError'));
    } finally {
      setLoading(false);
    }
  }, [rangeParams, language, t]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics, refreshTrigger]);

  const kpis = data?.kpis;
  const reportCurrency = data?.currency || 'USD';
  const unitLabel = reportCurrency === 'CDF' ? 'FC' : reportCurrency;
  const breakdown = data?.walletCurrencyBreakdown || [];

  return (
    <section aria-label={t('analytics.admin.sectionAria')} className="space-y-6">
      {/* Analytics Header & Date Controls */}
      <div className="p-5 sm:p-6 rounded-2xl bg-gradient-to-br from-[#111a2c] via-[#101827] to-[#0b111d] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#e7c985]">
            <Activity className="w-4 h-4 text-[#d6b36a]" />
            <span>{t('analytics.admin.eyebrow')}</span>
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white font-display">
            {t('analytics.admin.headline')}
          </h2>
          <p className="text-xs text-slate-400">
            {t('analytics.admin.subheadline', { currency: data?.primaryLaunchCurrency || 'USD' })}
          </p>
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

      {/* Currency-Segregated Wallet Breakdown Strip (Operational USD vs Segregated Historical CDF/RWF) */}
      {breakdown.length > 0 && (
        <div className="p-4 rounded-2xl bg-[#0e1625] border border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#e7c985] uppercase tracking-wider">
              {t('analytics.admin.poolsTitle')}
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              {t('analytics.admin.poolsMeta', { currency: data?.primaryLaunchCurrency || 'USD' })}
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {breakdown.map((pool) => (
              <div
                key={pool.currency}
                className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div>
                  <div className="font-bold text-white flex items-center gap-2">
                    <span>
                      {pool.currency === 'USD'
                        ? t('analytics.admin.poolLaunchLabel')
                        : t('analytics.admin.poolLegacyLabel', { currency: pool.currency })}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] font-mono text-slate-300">
                      {t('analytics.admin.walletCount', { count: formatNumber(pool.walletCount) })}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5 font-mono">
                    {t('analytics.admin.poolPromoPaid', {
                      promo: formatMoney(pool.totalPromotional ?? 0, pool.currency),
                      paid: formatMoney(pool.totalPaid ?? 0, pool.currency),
                    })}
                  </div>
                </div>
                <div className="text-right font-mono tabular-nums">
                  <div className="text-sm font-bold text-emerald-400">
                    {formatMoney(pool.availableTotal ?? pool.totalAvailable ?? 0, pool.currency)}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    {t('analytics.admin.poolReserved', {
                      amount: formatMoney(pool.reservedTotal ?? pool.totalReserved ?? 0, pool.currency),
                    })}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 8 Separated Financial KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <FinancialKpiCard
          label={t('analytics.admin.kpi.clientFundingTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalVerifiedClientFundingRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.clientFundingSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.windowDelta', {
                  amount: formatMoney(kpis.periodVerifiedClientFundingRwf, reportCurrency),
                })
              : undefined
          }
          tone="blue"
          icon={Landmark}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.platformRevTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalVerifiedPlatformRevenueRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.platformRevSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.windowDelta', {
                  amount: formatMoney(kpis.periodVerifiedPlatformRevenueRwf, reportCurrency),
                })
              : undefined
          }
          tone="gold"
          icon={TrendingUp}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.memberEarnTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalVerifiedMemberTaskEarningsRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.memberEarnSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.windowDelta', {
                  amount: formatMoney(kpis.periodVerifiedMemberTaskEarningsRwf, reportCurrency),
                })
              : undefined
          }
          tone="emerald"
          icon={ShieldCheck}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.walletLiabTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalMemberWalletLiabilitiesRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.walletLiabSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.withdrawableDelta', {
                  amount: formatMoney(kpis.withdrawableWalletLiabilitiesRwf, reportCurrency),
                })
              : undefined
          }
          tone="slate"
          icon={Wallet}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.completedWdrTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalCompletedWithdrawalsRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.completedWdrSub')}
          tone="emerald"
          icon={ArrowDownRight}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.pendingWdrTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.pendingWithdrawalValueRwf, reportCurrency, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.admin.kpi.pendingWdrSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.openRequestsDelta', { count: formatNumber(kpis.pendingWithdrawalCount) })
              : undefined
          }
          tone="amber"
          icon={Clock}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.activeMembersTitle')}
          valueText={kpis ? formatNumber(kpis.activeMembersCount) : '0'}
          subtitle={t('analytics.admin.kpi.activeMembersSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.registeredDelta', {
                  count: formatNumber(kpis.totalRegisteredMembersCount),
                })
              : undefined
          }
          tone="purple"
          icon={Users}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.admin.kpi.activeClientsTitle')}
          valueText={kpis ? formatNumber(kpis.activeExternalClientsCount) : '0'}
          subtitle={t('analytics.admin.kpi.activeClientsSub')}
          periodDeltaText={
            kpis
              ? t('analytics.admin.kpi.marketingReserveDelta', {
                  amount: formatMoney(kpis.marketingBudgetAvailableRwf, reportCurrency),
                })
              : undefined
          }
          tone="blue"
          icon={Building2}
          loading={loading && !data}
        />
      </div>

      {/* Main Animated Financial Performance Line/Area Chart */}
      <RevenueTrendChart
        title={t('analytics.admin.perfChartTitle')}
        subtitle={t('analytics.admin.perfChartSub')}
        data={data?.financialPerformanceSeries || []}
        currency={reportCurrency}
        series={[
          {
            key: 'verifiedPlatformRevenueRwf',
            label: t('analytics.admin.series.platformRev'),
            color: '#e7c985',
            isPrimary: true,
            gradientStartOpacity: 0.28,
          },
          {
            key: 'verifiedClientFundingRwf',
            label: t('analytics.admin.series.clientFunding'),
            color: '#38bdf8',
            gradientStartOpacity: 0.14,
          },
          {
            key: 'verifiedMemberTaskEarningsRwf',
            label: t('analytics.admin.series.taskEarnings'),
            color: '#10b981',
            gradientStartOpacity: 0.14,
          },
        ]}
        animationKey={animationKey}
        loading={loading && !data}
        error={error}
        onRetry={loadAnalytics}
      />

      {/* Row: Wallet Cash-Flow Grouped Bars + Reconciled Wallet Distribution Donut */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-7">
          <WalletCashFlowChart
            title={t('analytics.admin.cashFlowTitle')}
            subtitle={t('analytics.admin.cashFlowSub', { currency: reportCurrency })}
            currency={reportCurrency}
            data={data?.walletCashFlowSeries || []}
            series={[
              {
                key: 'verifiedCreditsRwf',
                countKey: 'verifiedCreditsCount',
                label: t('analytics.admin.series.verifiedCredits'),
                color: '#10b981',
                totalAmountRwf: data?.walletCashFlowTotals.verifiedCredits.amountRwf || 0,
                totalTxCount: data?.walletCashFlowTotals.verifiedCredits.txCount || 0,
              },
              {
                key: 'completedWithdrawalsRwf',
                countKey: 'completedWithdrawalsCount',
                label: t('analytics.admin.series.completedPayouts'),
                color: '#38bdf8',
                totalAmountRwf: data?.walletCashFlowTotals.completedWithdrawals.amountRwf || 0,
                totalTxCount: data?.walletCashFlowTotals.completedWithdrawals.txCount || 0,
              },
              {
                key: 'approvedAdjustmentsRwf',
                countKey: 'approvedAdjustmentsCount',
                label: t('analytics.admin.series.approvedAdjustments'),
                color: '#a855f7',
                totalAmountRwf: data?.walletCashFlowTotals.approvedAdjustments.amountRwf || 0,
                totalTxCount: data?.walletCashFlowTotals.approvedAdjustments.txCount || 0,
                note:
                  data && data.walletCashFlowTotals.approvedAdjustments.netDeltaRwf !== 0
                    ? t('analytics.admin.series.netDelta', {
                        amount: formatMoney(data.walletCashFlowTotals.approvedAdjustments.netDeltaRwf, reportCurrency),
                      })
                    : undefined,
              },
              {
                key: 'promotionalCreditsRwf',
                countKey: 'promotionalCreditsCount',
                label: t('analytics.admin.series.promoCredits'),
                color: '#d6b36a',
                totalAmountRwf: data?.walletCashFlowTotals.promotionalCredits.amountRwf || 0,
                totalTxCount: data?.walletCashFlowTotals.promotionalCredits.txCount || 0,
                note: t('analytics.admin.nonWithdrawable'),
              },
            ]}
            animationKey={animationKey}
            loading={loading && !data}
          />
        </div>

        <div className="xl:col-span-5">
          <WalletDistributionChart
            title={t('analytics.admin.walletDistTitle')}
            subtitle={t('analytics.admin.walletDistSub')}
            totalRwf={data?.walletDistribution.totalRwf || 0}
            currency={reportCurrency}
            centerLabel={t('analytics.admin.walletDistCenter')}
            segments={data?.walletDistribution.segments || []}
            animationKey={animationKey}
            loading={loading && !data}
            footnote={
              data
                ? t('analytics.admin.walletDistFootnote', {
                    count: formatNumber(data.walletDistribution.walletCount),
                    amount: formatMoney(data.walletDistribution.withdrawableLiabilitiesRwf, reportCurrency),
                  })
                : undefined
            }
          />
        </div>
      </div>

      {/* Member Acquisition Graph */}
      <MemberGrowthChart
        series={data?.memberAcquisitionSeries || []}
        summary={
          data?.memberAcquisitionSummary || {
            totalRegisteredMembers: 0,
            activePayingMembers: 0,
            kycApprovedMembers: 0,
            suspendedMembers: 0,
            periodRegistrations: 0,
            periodSubscriptionsActivated: 0,
          }
        }
        animationKey={animationKey}
        loading={loading && !data}
      />

      {/* Task Marketplace & Withdrawal Monitoring */}
      <TaskMarketplaceAnalytics
        taskMarketplace={
          data?.taskMarketplace || {
            totalTasks: 0,
            tasksPublished: 0,
            tasksWithAvailableSlots: 0,
            tasksCompleted: 0,
            clientTasksAwaitingApproval: 0,
            submissionsAwaitingQaReview: 0,
            closedOrSuspendedTasks: 0,
            budgets: {
              totalAllocatedRwf: 0,
              totalDisbursedRwf: 0,
              totalRemainingRwf: 0,
              totalReleasedOrRefundedRwf: 0,
              company: { taskCount: 0, allocatedRwf: 0, disbursedRwf: 0, remainingRwf: 0, releasedOrRefundedRwf: 0 },
              client: { taskCount: 0, allocatedRwf: 0, disbursedRwf: 0, remainingRwf: 0, releasedOrRefundedRwf: 0 },
            },
            categories: [],
          }
        }
        withdrawalMonitoring={
          data?.withdrawalMonitoring || {
            statuses: [],
            pendingValueRwf: 0,
            pendingCount: 0,
            completedRequestWithdrawalsRwf: 0,
            completedBatchPayoutsRwf: 0,
            totalHistoricalDisbursedRwf: 0,
            fridayBatches: { totalBatches: 0, completedBatches: 0, openBatches: 0 },
          }
        }
        currency={reportCurrency}
        loading={loading && !data}
      />

      {data && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-2 text-[11px] font-mono text-slate-500">
          <span className="flex items-center gap-1.5">
            <Coins className="w-3.5 h-3.5 text-[#d6b36a]" />
            <span>
              {t('analytics.admin.marketingDisbursedFooter', {
                amount: formatMoney(data.kpis.marketingBudgetDisbursedRwf, reportCurrency),
              })}
            </span>
          </span>
          <span>
            {t('analytics.admin.snapshotGenerated', { ts: formatDateTime(data.generatedAt) })}
          </span>
        </div>
      )}
    </section>
  );
};
