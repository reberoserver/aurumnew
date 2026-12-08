import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { AnalyticsRangeParams, ClientAnalyticsResponse } from '../../types.ts';
import { ChartDateFilter } from './ChartDateFilter.tsx';
import { FinancialKpiCard } from './FinancialKpiCard.tsx';
import { RevenueTrendChart } from './RevenueTrendChart.tsx';
import { WalletDistributionChart } from './WalletDistributionChart.tsx';
import {
  Activity,
  Briefcase,
  CheckCircle2,
  CreditCard,
  Layers,
  Lock,
  RotateCcw,
  Wallet,
} from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';
import { formatCurrencyValueOnly } from '../../config/market.ts';

interface ClientAnalyticsSectionProps {
  refreshTrigger?: number;
}

export const ClientAnalyticsSection: React.FC<ClientAnalyticsSectionProps> = ({ refreshTrigger = 0 }) => {
  const { t, language, formatMoney, formatNumber } = useLanguage();
  const [rangeParams, setRangeParams] = useState<AnalyticsRangeParams>({ range: '30d' });
  const [data, setData] = useState<ClientAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [animationKey, setAnimationKey] = useState(1);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getClientAnalytics(rangeParams);
      setData(res);
      setAnimationKey((k) => k + 1);
    } catch (err: any) {
      setError(err.message || t('analytics.client.loadError'));
    } finally {
      setLoading(false);
    }
  }, [rangeParams, language, t]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics, refreshTrigger]);

  const kpis = data?.kpis;
  const spending = data?.taskSpendingBreakdown;
  const perf = data?.taskPerformance;
  const cur = data?.currency || 'USD';
  const unitLabel = cur === 'CDF' ? 'FC' : cur;

  const disbursedPct =
    spending && spending.totalBudgetAllocatedRwf > 0
      ? Math.min(100, (spending.verifiedRewardsPaidRwf / spending.totalBudgetAllocatedRwf) * 100)
      : 0;

  return (
    <section aria-label={t('analytics.client.sectionAria')} className="space-y-6">
      <div className="p-5 sm:p-6 rounded-2xl bg-gradient-to-br from-[#111a2c] via-[#101827] to-[#0b111d] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-[#e7c985]">
            <Activity className="w-4 h-4 text-[#d6b36a]" />
            <span>{t('analytics.client.eyebrow')}</span>
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white font-display">
            {t('analytics.client.headline')}
          </h2>
          <p className="text-xs text-slate-400">{t('analytics.client.subheadline')}</p>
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

      {/* 6 Client Financial KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <FinancialKpiCard
          label={t('analytics.client.kpi.totalFundingTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.totalVerifiedFundingRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.client.kpi.totalFundingSub')}
          periodDeltaText={
            data
              ? t('analytics.client.kpi.windowConfirmed', {
                  amount: formatMoney(data.depositSummary.confirmedSuccessfulRwf, cur),
                })
              : undefined
          }
          tone="gold"
          icon={CreditCard}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.client.kpi.availableTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.availablePrepaidBalanceRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.client.kpi.availableSub')}
          tone="emerald"
          icon={Wallet}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.client.kpi.reservedTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.reservedTaskBudgetRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.client.kpi.reservedSub')}
          tone="amber"
          icon={Lock}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.client.kpi.spentTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.spentTaskBudgetRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.client.kpi.spentSub')}
          tone="blue"
          icon={CheckCircle2}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.client.kpi.refundedTitle')}
          valueText={kpis ? formatCurrencyValueOnly(kpis.refundedTaskBudgetRwf, cur, language) : '$0.00'}
          unitLabel={unitLabel}
          subtitle={t('analytics.client.kpi.refundedSub')}
          tone="purple"
          icon={RotateCcw}
          loading={loading && !data}
        />

        <FinancialKpiCard
          label={t('analytics.client.kpi.activeTasksTitle')}
          valueText={kpis ? formatNumber(kpis.activeTasksCount) : '0'}
          subtitle={t('analytics.client.kpi.activeTasksSub')}
          periodDeltaText={
            perf
              ? t('analytics.client.kpi.totalTasksCreated', { count: formatNumber(perf.totalTasksCreated) })
              : undefined
          }
          tone="slate"
          icon={Briefcase}
          loading={loading && !data}
        />
      </div>

      {/* Funding History & Disbursement Trend */}
      <RevenueTrendChart
        title={t('analytics.client.chart.fundingTitle')}
        subtitle={t('analytics.client.chart.fundingSub')}
        data={data?.depositHistorySeries || []}
        currency={cur}
        series={[
          {
            key: 'confirmedSuccessfulRwf',
            label: t('analytics.client.series.confirmedDeposits'),
            color: '#10b981',
            isPrimary: true,
            gradientStartOpacity: 0.25,
          },
          {
            key: 'verifiedRewardsDisbursedRwf',
            label: t('analytics.client.series.verifiedDisbursed'),
            color: '#38bdf8',
            gradientStartOpacity: 0.15,
          },
          {
            key: 'initiatedPendingRwf',
            label: t('analytics.client.series.initiatedPending'),
            color: '#d6b36a',
            gradientStartOpacity: 0.12,
          },
          {
            key: 'failedOrRefundedRwf',
            label: t('analytics.client.series.failedRefunded'),
            color: '#ef4444',
            gradientStartOpacity: 0.08,
          },
        ]}
        animationKey={animationKey}
        loading={loading && !data}
        error={error}
        onRetry={loadAnalytics}
        emptyMessage={t('analytics.client.chart.fundingEmpty')}
      />

      {/* Account Allocation Donut + Task Budget Spending Breakdown */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-5">
          <WalletDistributionChart
            title={t('analytics.client.chart.allocTitle')}
            subtitle={t('analytics.client.chart.allocSub')}
            totalRwf={data?.fundingDistribution.totalRwf || 0}
            currency={cur}
            centerLabel={t('analytics.client.chart.allocCenter')}
            segments={data?.fundingDistribution.segments || []}
            animationKey={animationKey}
            loading={loading && !data}
          />
        </div>

        <div className="xl:col-span-7 p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3.5">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white font-display flex items-center gap-2">
                <Layers className="w-4 h-4 text-[#d6b36a]" />
                <span>{t('analytics.client.spendingTitle')}</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">{t('analytics.client.spendingSub')}</p>
            </div>
            <span className="text-[11px] font-mono text-sky-400 tabular-nums">
              {t('analytics.client.pctDisbursed', { pct: disbursedPct.toFixed(1) })}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
              <div className="text-[11px] text-slate-400">{t('analytics.client.totalAllocated')}</div>
              <div className="text-base font-bold text-white font-mono tabular-nums mt-0.5">
                {formatMoney(spending?.totalBudgetAllocatedRwf || 0, cur)}
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
              <div className="text-[11px] text-slate-400">{t('analytics.client.verifiedPaid')}</div>
              <div className="text-base font-bold text-sky-400 font-mono tabular-nums mt-0.5">
                {formatMoney(spending?.verifiedRewardsPaidRwf || 0, cur)}
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
              <div className="text-[11px] text-slate-400">{t('analytics.client.remainingBudget')}</div>
              <div className="text-base font-bold text-[#e7c985] font-mono tabular-nums mt-0.5">
                {formatMoney(spending?.remainingTaskBudgetRwf || 0, cur)}
              </div>
            </div>
          </div>

          {!spending || spending.topTasks.length === 0 ? (
            <div className="py-8 text-center rounded-xl bg-[#0a0f1a] border border-slate-800/70 text-xs text-slate-400">
              {t('analytics.client.noTasks')}
            </div>
          ) : (
            <div className="space-y-2.5">
              {spending.topTasks.map((task) => {
                const pct =
                  task.allocatedRwf > 0
                    ? Math.min(100, (task.disbursedRwf / task.allocatedRwf) * 100)
                    : 0;
                return (
                  <div
                    key={task.id}
                    className="p-3 rounded-xl bg-[#0a0f1a]/85 border border-slate-800/80 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-white truncate max-w-xs">{task.title}</span>
                      <span className="font-mono text-[11px] text-slate-300 tabular-nums">
                        {t('analytics.client.slotsDisbursed', {
                          done: formatNumber(task.completedAssignments),
                          max: formatNumber(task.maxAssignments),
                        })}{' '}
                        <strong className="text-sky-400">{formatMoney(task.disbursedRwf, cur)}</strong> /{' '}
                        {formatMoney(task.allocatedRwf, cur)}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-400 to-emerald-400 transition-all duration-500"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Task Lifecycle & Submission QA Outcomes */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
          <h3 className="text-sm font-bold text-white font-display">{t('analytics.client.lifecycleTitle')}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusDraft')}</div>
              <div className="text-base font-bold text-slate-200 font-mono tabular-nums">
                {formatNumber(perf?.draftTasks || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusPendingApproval')}</div>
              <div className="text-base font-bold text-amber-300 font-mono tabular-nums">
                {formatNumber(perf?.pendingApprovalTasks || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusPublishedActive')}</div>
              <div className="text-base font-bold text-emerald-400 font-mono tabular-nums">
                {formatNumber(perf?.publishedActiveTasks || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusCompleted')}</div>
              <div className="text-base font-bold text-[#e7c985] font-mono tabular-nums">
                {formatNumber(perf?.completedTasks || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusRejectedChanges')}</div>
              <div className="text-base font-bold text-red-400 font-mono tabular-nums">
                {formatNumber(perf?.rejectedOrChangesTasks || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.statusCancelledSuspended')}</div>
              <div className="text-base font-bold text-slate-400 font-mono tabular-nums">
                {formatNumber(perf?.cancelledOrSuspendedTasks || 0)}
              </div>
            </div>
          </div>
        </div>

        <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
          <h3 className="text-sm font-bold text-white font-display">{t('analytics.client.outcomesTitle')}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.totalSubmitted')}</div>
              <div className="text-base font-bold text-white font-mono tabular-nums">
                {formatNumber(perf?.submissions.total || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.qaApproved')}</div>
              <div className="text-base font-bold text-emerald-400 font-mono tabular-nums">
                {formatNumber(perf?.submissions.approved || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.pendingQa')}</div>
              <div className="text-base font-bold text-amber-300 font-mono tabular-nums">
                {formatNumber(perf?.submissions.pending || 0)}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80">
              <div className="text-[10px] text-slate-400">{t('analytics.client.rejectedRevision')}</div>
              <div className="text-base font-bold text-red-400 font-mono tabular-nums">
                {formatNumber((perf?.submissions.rejected || 0) + (perf?.submissions.revisionRequested || 0))}
              </div>
            </div>
          </div>
          {data && (
            <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/80 text-[11px] font-mono text-slate-400 flex flex-wrap items-center justify-between gap-2">
              <span>
                {t('analytics.client.pendingDepositsWindow', {
                  amount: formatMoney(data.depositSummary.initiatedPendingRwf, cur),
                  count: formatNumber(data.depositSummary.initiatedPendingCount),
                })}
              </span>
              <span>
                {t('analytics.client.failedRefundedWindow', {
                  amount: formatMoney(data.depositSummary.failedOrRefundedRwf, cur),
                  count: formatNumber(data.depositSummary.failedOrRefundedCount),
                })}
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
