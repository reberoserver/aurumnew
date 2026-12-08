import React, { useId, useMemo, useState } from 'react';
import {
  buildSmoothAreaPath,
  buildSmoothLinePath,
  formatAnalyticsBucketLabel,
  Point2D,
} from './formatters.ts';
import { Users } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

interface MemberGrowthPoint {
  bucket: string;
  label: string;
  newRegistrations: number;
  activatedPaidSubscriptions: number;
}

interface MemberAcquisitionSummary {
  totalRegisteredMembers: number;
  activePayingMembers: number;
  kycApprovedMembers: number;
  suspendedMembers: number;
  periodRegistrations: number;
  periodSubscriptionsActivated: number;
}

interface MemberGrowthChartProps {
  series: MemberGrowthPoint[];
  summary: MemberAcquisitionSummary;
  animationKey: number | string;
  loading?: boolean;
}

export const MemberGrowthChart: React.FC<MemberGrowthChartProps> = ({
  series,
  summary,
  animationKey,
  loading,
}) => {
  const { t, language, formatNumber } = useLanguage();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 680;
  const height = 220;
  const padL = 38;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const baselineY = padT + plotH;

  const maxValue = useMemo(() => {
    let m = 0;
    for (const d of series) {
      if (d.newRegistrations > m) m = d.newRegistrations;
      if (d.activatedPaidSubscriptions > m) m = d.activatedPaidSubscriptions;
    }
    return m > 0 ? Math.max(4, Math.ceil(m * 1.2)) : 5;
  }, [series]);

  const yTicks = useMemo(() => {
    const steps = 4;
    return Array.from({ length: steps + 1 }, (_, i) => {
      const ratio = i / steps;
      return {
        val: Math.round(maxValue * (1 - ratio)),
        y: padT + plotH * ratio,
      };
    });
  }, [maxValue, padT, plotH]);

  const xPositions = useMemo(() => {
    if (series.length <= 1) return series.map(() => padL + plotW / 2);
    return series.map((_, idx) => padL + (idx / (series.length - 1)) * plotW);
  }, [series, padL, plotW]);

  const labelStep = useMemo(() => {
    if (series.length <= 8) return 1;
    if (series.length <= 16) return 2;
    return Math.ceil(series.length / 7);
  }, [series.length]);

  const hasAny = useMemo(
    () => series.some((d) => d.newRegistrations > 0 || d.activatedPaidSubscriptions > 0),
    [series]
  );

  const regPoints: Point2D[] = useMemo(
    () =>
      series.map((d, idx) => ({
        x: xPositions[idx],
        y: baselineY - (Math.max(0, d.newRegistrations) / maxValue) * plotH,
      })),
    [series, xPositions, baselineY, maxValue, plotH]
  );

  const subPoints: Point2D[] = useMemo(
    () =>
      series.map((d, idx) => ({
        x: xPositions[idx],
        y: baselineY - (Math.max(0, d.activatedPaidSubscriptions) / maxValue) * plotH,
      })),
    [series, xPositions, baselineY, maxValue, plotH]
  );

  const activeDatum = hoverIdx !== null && hoverIdx < series.length ? series[hoverIdx] : null;
  const activeX = hoverIdx !== null && hoverIdx < xPositions.length ? xPositions[hoverIdx] : null;

  return (
    <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800/80 pb-3.5">
        <div>
          <h3 className="text-sm sm:text-base font-bold text-white font-display">
            {t('analytics.growth.title')}
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">{t('analytics.growth.subtitle')}</p>
        </div>

        <div className="flex items-center gap-3 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-slate-300">
            <span className="w-2.5 h-2.5 rounded-sm bg-sky-400" />
            <span>{t('analytics.growth.newRegistrations')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-slate-300">
            <span className="w-2.5 h-2.5 rounded-sm bg-purple-400" />
            <span>{t('analytics.growth.paidActivations')}</span>
          </span>
        </div>
      </div>

      {/* Distinct Cohort Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
          <div className="text-[11px] text-slate-400">{t('analytics.growth.registeredAccounts')}</div>
          <div className="text-base font-bold text-sky-400 font-mono tabular-nums mt-0.5">
            {formatNumber(summary.totalRegisteredMembers)}
          </div>
          <div className="text-[10px] text-slate-400 font-mono tabular-nums">
            {t('analytics.growth.inWindowDelta', { count: formatNumber(summary.periodRegistrations) })}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
          <div className="text-[11px] text-slate-400">{t('analytics.growth.activePaying')}</div>
          <div className="text-base font-bold text-purple-400 font-mono tabular-nums mt-0.5">
            {formatNumber(summary.activePayingMembers)}
          </div>
          <div className="text-[10px] text-slate-400 font-mono tabular-nums">
            {t('analytics.growth.activatedDelta', { count: formatNumber(summary.periodSubscriptionsActivated) })}
          </div>
        </div>

        <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
          <div className="text-[11px] text-slate-400">{t('analytics.growth.kycVerified')}</div>
          <div className="text-base font-bold text-emerald-400 font-mono tabular-nums mt-0.5">
            {formatNumber(summary.kycApprovedMembers)}
          </div>
          <div className="text-[10px] text-slate-400">{t('analytics.growth.approvedIdentityChecks')}</div>
        </div>

        <div className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90">
          <div className="text-[11px] text-slate-400">{t('analytics.growth.suspendedAccounts')}</div>
          <div className="text-base font-bold text-red-400 font-mono tabular-nums mt-0.5">
            {formatNumber(summary.suspendedMembers)}
          </div>
          <div className="text-[10px] text-slate-400">{t('analytics.growth.excludedFromPool')}</div>
        </div>
      </div>

      {loading ? (
        <div className="h-[200px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 animate-pulse flex items-center justify-center text-xs text-slate-500">
          {t('analytics.growth.loading')}
        </div>
      ) : !hasAny ? (
        <div className="h-[190px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 flex flex-col items-center justify-center gap-2 text-center px-4">
          <Users className="w-5 h-5 text-slate-500" />
          <div className="text-xs font-semibold text-slate-300">{t('analytics.growth.emptyTitle')}</div>
          <div className="text-[11px] text-slate-400">{t('analytics.growth.emptyBody')}</div>
        </div>
      ) : (
        <div className="relative select-none" onMouseLeave={() => setHoverIdx(null)}>
          <svg
            key={String(animationKey)}
            viewBox={`0 0 ${width} ${height}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label={t('analytics.growth.title')}
          >
            <defs>
              <linearGradient id={`mg-reg-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.22" />
                <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.01" />
              </linearGradient>
              <linearGradient id={`mg-sub-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#a855f7" stopOpacity="0.26" />
                <stop offset="100%" stopColor="#a855f7" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, i) => (
              <g key={i}>
                <line
                  x1={padL}
                  y1={tick.y}
                  x2={width - padR}
                  y2={tick.y}
                  stroke="#1e293b"
                  strokeDasharray={tick.val === 0 ? undefined : '3 4'}
                />
                <text
                  x={padL - 8}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px] font-mono tabular-nums"
                >
                  {tick.val}
                </text>
              </g>
            ))}

            <path
              d={buildSmoothAreaPath(regPoints, baselineY, padT, baselineY)}
              fill={`url(#mg-reg-${uid})`}
              className="aurum-chart-area"
            />
            <path
              d={buildSmoothAreaPath(subPoints, baselineY, padT, baselineY)}
              fill={`url(#mg-sub-${uid})`}
              className="aurum-chart-area"
              style={{ animationDelay: '90ms' }}
            />

            <path
              d={buildSmoothLinePath(regPoints, padT, baselineY)}
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2"
              strokeLinecap="round"
              pathLength={1}
              className="aurum-chart-line"
            />
            <path
              d={buildSmoothLinePath(subPoints, padT, baselineY)}
              fill="none"
              stroke="#a855f7"
              strokeWidth="2.4"
              strokeLinecap="round"
              pathLength={1}
              className="aurum-chart-line"
              style={{ animationDelay: '90ms' }}
            />

            {series.map((d, idx) => {
              const isEdge = idx === 0 || idx === series.length - 1;
              if (!isEdge && idx % labelStep !== 0) return null;
              const locLabel = formatAnalyticsBucketLabel(d.bucket, d.label, language);
              return (
                <text
                  key={d.bucket}
                  x={xPositions[idx]}
                  y={height - 6}
                  textAnchor={idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle'}
                  className="fill-slate-400 text-[10px] font-mono"
                >
                  {locLabel}
                </text>
              );
            })}

            {hoverIdx !== null && activeX !== null && activeDatum && (
              <g>
                <line
                  x1={activeX}
                  y1={padT}
                  x2={activeX}
                  y2={baselineY}
                  stroke="#a855f7"
                  strokeOpacity="0.45"
                  strokeDasharray="3 3"
                />
                <circle
                  cx={activeX}
                  cy={regPoints[hoverIdx].y}
                  r={4}
                  fill="#0c121e"
                  stroke="#38bdf8"
                  strokeWidth="2.5"
                />
                <circle
                  cx={activeX}
                  cy={subPoints[hoverIdx].y}
                  r={4}
                  fill="#0c121e"
                  stroke="#a855f7"
                  strokeWidth="2.5"
                />
              </g>
            )}

            {series.map((d, idx) => {
              const colW = series.length > 1 ? plotW / series.length : plotW;
              return (
                <rect
                  key={`hit-${d.bucket}`}
                  x={Math.max(padL, xPositions[idx] - colW / 2)}
                  y={padT}
                  width={colW}
                  height={plotH}
                  fill="transparent"
                  className="cursor-crosshair focus:outline-none"
                  tabIndex={0}
                  onMouseEnter={() => setHoverIdx(idx)}
                  onFocus={() => setHoverIdx(idx)}
                  onClick={() => setHoverIdx(idx)}
                />
              );
            })}
          </svg>

          {activeDatum && activeX !== null && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-[195px] rounded-xl bg-[#0a0f1a]/95 border border-slate-700/90 shadow-2xl p-3 text-xs"
              style={{
                left: activeX > width * 0.62 ? undefined : `${Math.min(72, Math.max(4, (activeX / width) * 100))}%`,
                right: activeX > width * 0.62 ? `${Math.min(68, Math.max(4, ((width - activeX) / width) * 100))}%` : undefined,
              }}
            >
              <div className="text-[11px] font-mono font-semibold text-purple-300 border-b border-slate-800 pb-1.5 mb-1.5">
                {formatAnalyticsBucketLabel(activeDatum.bucket, activeDatum.label, language)} ({activeDatum.bucket})
              </div>
              <div className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-4">
                  <span className="text-slate-300">{t('analytics.growth.tooltipReg')}</span>
                  <span className="font-mono font-bold text-sky-400 tabular-nums">
                    {formatNumber(activeDatum.newRegistrations)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-slate-300">{t('analytics.growth.tooltipAct')}</span>
                  <span className="font-mono font-bold text-purple-400 tabular-nums">
                    {formatNumber(activeDatum.activatedPaidSubscriptions)}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
