import React from 'react';
import { AdminAnalyticsOverviewResponse } from '../../types.ts';
import { Briefcase, CalendarCheck, Layers, ShieldAlert } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

interface TaskMarketplaceAnalyticsProps {
  taskMarketplace: AdminAnalyticsOverviewResponse['taskMarketplace'];
  withdrawalMonitoring: AdminAnalyticsOverviewResponse['withdrawalMonitoring'];
  currency?: string;
  loading?: boolean;
}

export const TaskMarketplaceAnalytics: React.FC<TaskMarketplaceAnalyticsProps> = ({
  taskMarketplace,
  withdrawalMonitoring,
  currency = 'USD',
  loading,
}) => {
  const { t, formatMoney, formatNumber, tStatus } = useLanguage();

  if (loading) {
    return (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="h-[340px] rounded-2xl bg-[#101827] border border-slate-800 animate-pulse" />
        <div className="h-[340px] rounded-2xl bg-[#101827] border border-slate-800 animate-pulse" />
      </div>
    );
  }

  const maxCategoryDisbursed = Math.max(
    1,
    ...taskMarketplace.categories.map((c) => c.disbursedRwf)
  );

  const companyUtilizationPct =
    taskMarketplace.budgets.company.allocatedRwf > 0
      ? Math.min(100, (taskMarketplace.budgets.company.disbursedRwf / taskMarketplace.budgets.company.allocatedRwf) * 100)
      : 0;

  const clientUtilizationPct =
    taskMarketplace.budgets.client.allocatedRwf > 0
      ? Math.min(100, (taskMarketplace.budgets.client.disbursedRwf / taskMarketplace.budgets.client.allocatedRwf) * 100)
      : 0;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Task Marketplace & Budget Analytics */}
      <div className="lg:col-span-7 p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-5">
        <div className="flex items-center justify-between border-b border-slate-800/80 pb-3.5">
          <div>
            <h3 className="text-sm sm:text-base font-bold text-white font-display flex items-center gap-2">
              <Briefcase className="w-4 h-4 text-[#d6b36a]" />
              <span>{t('analytics.mkt.title')}</span>
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">{t('analytics.mkt.subtitle')}</p>
          </div>
          <span className="text-[11px] font-mono text-slate-400 tabular-nums">
            {t('analytics.mkt.totalTasksCount', { count: formatNumber(taskMarketplace.totalTasks) })}
          </span>
        </div>

        {/* Task Lifecycle Funnel Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
            <div className="text-[10px] text-slate-400">{t('analytics.mkt.published')}</div>
            <div className="text-base font-bold text-white font-mono tabular-nums mt-0.5">
              {formatNumber(taskMarketplace.tasksPublished)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
            <div className="text-[10px] text-slate-400">{t('analytics.mkt.openSlots')}</div>
            <div className="text-base font-bold text-emerald-400 font-mono tabular-nums mt-0.5">
              {formatNumber(taskMarketplace.tasksWithAvailableSlots)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
            <div className="text-[10px] text-slate-400">{t('analytics.mkt.completed')}</div>
            <div className="text-base font-bold text-[#e7c985] font-mono tabular-nums mt-0.5">
              {formatNumber(taskMarketplace.tasksCompleted)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
            <div className="text-[10px] text-slate-400">{t('analytics.mkt.clientApprovalQ')}</div>
            <div className="text-base font-bold text-sky-400 font-mono tabular-nums mt-0.5">
              {formatNumber(taskMarketplace.clientTasksAwaitingApproval)}
            </div>
          </div>
          <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90 col-span-2 sm:col-span-1">
            <div className="text-[10px] text-slate-400">{t('analytics.mkt.qaSubmissionsQ')}</div>
            <div className="text-base font-bold text-amber-300 font-mono tabular-nums mt-0.5">
              {formatNumber(taskMarketplace.submissionsAwaitingQaReview)}
            </div>
          </div>
        </div>

        {/* Budget Utilization Bars */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl bg-[#0a0f1a] border border-slate-800/90 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-[#e7c985]" />
                <span>{t('analytics.mkt.companyTasks', { count: formatNumber(taskMarketplace.budgets.company.taskCount) })}</span>
              </span>
              <span className="font-mono text-[11px] text-[#e7c985] tabular-nums">
                {t('analytics.mkt.pctSpent', { pct: companyUtilizationPct.toFixed(1) })}
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-[#d6b36a] to-[#e7c985] transition-all duration-500"
                style={{ width: `${companyUtilizationPct}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
              <span>{t('analytics.mkt.disbursedLabel', { amount: formatMoney(taskMarketplace.budgets.company.disbursedRwf, currency) })}</span>
              <span>{t('analytics.mkt.allocatedLabel', { amount: formatMoney(taskMarketplace.budgets.company.allocatedRwf, currency) })}</span>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#0a0f1a] border border-slate-800/90 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-200 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-sky-400" />
                <span>{t('analytics.mkt.clientTasks', { count: formatNumber(taskMarketplace.budgets.client.taskCount) })}</span>
              </span>
              <span className="font-mono text-[11px] text-sky-400 tabular-nums">
                {t('analytics.mkt.pctSpent', { pct: clientUtilizationPct.toFixed(1) })}
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-sky-400 transition-all duration-500"
                style={{ width: `${clientUtilizationPct}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 tabular-nums">
              <span>{t('analytics.mkt.disbursedLabel', { amount: formatMoney(taskMarketplace.budgets.client.disbursedRwf, currency) })}</span>
              <span>{t('analytics.mkt.allocatedLabel', { amount: formatMoney(taskMarketplace.budgets.client.allocatedRwf, currency) })}</span>
            </div>
          </div>
        </div>

        {/* Top Task Categories Breakdown */}
        <div className="space-y-2.5">
          <div className="text-xs font-semibold text-slate-300">{t('analytics.mkt.categoryBreakdown')}</div>
          {taskMarketplace.categories.length === 0 ? (
            <div className="text-xs text-slate-400 py-4 text-center rounded-xl bg-[#0a0f1a] border border-slate-800/70">
              {t('analytics.mkt.noCategories')}
            </div>
          ) : (
            <div className="space-y-2">
              {taskMarketplace.categories.slice(0, 5).map((cat) => {
                const w = Math.max(2, (cat.disbursedRwf / maxCategoryDisbursed) * 100);
                return (
                  <div key={cat.id} className="p-2.5 rounded-xl bg-[#0a0f1a]/80 border border-slate-800/80 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-slate-200 truncate">{cat.name}</span>
                      <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums shrink-0">
                        <span className="text-slate-400">
                          {t('analytics.mkt.catActiveTotal', {
                            active: formatNumber(cat.activeTasks),
                            total: formatNumber(cat.totalTasks),
                          })}
                        </span>
                        <span className="text-emerald-400 font-semibold">{formatMoney(cat.disbursedRwf, currency)}</span>
                      </div>
                    </div>
                    <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-emerald-400/90 transition-all duration-500"
                        style={{ width: `${w}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Withdrawal & Friday Settlement Monitoring */}
      <div className="lg:col-span-5 p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col justify-between gap-5">
        <div className="space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3.5">
            <div>
              <h3 className="text-sm sm:text-base font-bold text-white font-display flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-sky-400" />
                <span>{t('analytics.wdr.title')}</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">{t('analytics.wdr.subtitle')}</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
              <div className="text-[11px] text-slate-400">{t('analytics.wdr.openQueue')}</div>
              <div className="text-base font-bold text-amber-300 font-mono tabular-nums mt-0.5">
                {formatMoney(withdrawalMonitoring.pendingValueRwf, currency)}
              </div>
              <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                {t('analytics.wdr.pendingInFlight', { count: formatNumber(withdrawalMonitoring.pendingCount) })}
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
              <div className="text-[11px] text-slate-400">{t('analytics.wdr.completedPayouts')}</div>
              <div className="text-base font-bold text-emerald-400 font-mono tabular-nums mt-0.5">
                {formatMoney(withdrawalMonitoring.totalHistoricalDisbursedRwf, currency)}
              </div>
              <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                {t('analytics.wdr.reqBatchSummary', {
                  req: formatMoney(withdrawalMonitoring.completedRequestWithdrawalsRwf, currency),
                  batch: formatMoney(withdrawalMonitoring.completedBatchPayoutsRwf, currency),
                })}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            {withdrawalMonitoring.statuses.map((st) => (
              <div
                key={st.status}
                className="px-3 py-2.5 rounded-xl bg-[#0a0f1a]/85 border border-slate-800/80 flex items-center justify-between gap-2 text-xs"
              >
                <span className="flex items-center gap-2 text-slate-200">
                  <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: st.color }} />
                  <span className="font-medium">{tStatus(st.status)}</span>
                </span>
                <div className="flex items-center gap-3 font-mono tabular-nums text-[11px]">
                  <span className="text-slate-400">
                    {t('analytics.wdr.reqCount', { count: formatNumber(st.count) })}
                  </span>
                  <span className="font-bold text-white min-w-[92px] text-right">
                    {formatMoney(st.amountRwf, currency)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="p-3.5 rounded-xl bg-[#0a0f1a] border border-slate-800 flex items-center justify-between text-xs">
          <span className="flex items-center gap-2 text-slate-300">
            <CalendarCheck className="w-4 h-4 text-[#d6b36a]" />
            <span>{t('analytics.wdr.fridayBatchesLabel')}</span>
          </span>
          <span className="font-mono text-[11px] text-slate-300 tabular-nums">
            {t('analytics.wdr.fridayBatchesSummary', {
              completed: formatNumber(withdrawalMonitoring.fridayBatches.completedBatches),
              open: formatNumber(withdrawalMonitoring.fridayBatches.openBatches),
              total: formatNumber(withdrawalMonitoring.fridayBatches.totalBatches),
            })}
          </span>
        </div>
      </div>
    </div>
  );
};
