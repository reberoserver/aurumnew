import React, { useId, useMemo, useState } from 'react';
import {
  buildSmoothAreaPath,
  buildSmoothLinePath,
  formatAnalyticsBucketLabel,
  formatCompactCurrency,
  Point2D,
} from './formatters.ts';
import { AlertCircle, BarChart3, RefreshCw } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

export interface TrendSeriesConfig {
  key: string;
  label: string;
  color: string;
  gradientStartOpacity?: number;
  isPrimary?: boolean;
}

export interface TrendDatum {
  bucket: string;
  label: string;
  [key: string]: string | number;
}

interface RevenueTrendChartProps {
  title: string;
  subtitle: string;
  data: TrendDatum[];
  series: TrendSeriesConfig[];
  animationKey: number | string;
  currency?: string;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  emptyMessage?: string;
  valueFormatter?: (val: number) => string;
  height?: number;
}

export const RevenueTrendChart: React.FC<RevenueTrendChartProps> = ({
  title,
  subtitle,
  data,
  series,
  animationKey,
  currency = 'USD',
  loading,
  error,
  onRetry,
  emptyMessage,
  valueFormatter,
  height = 290,
}) => {
  const { t, language, formatMoney } = useLanguage();
  const formatVal = valueFormatter || ((val: number) => formatMoney(val, currency));
  const resolvedEmptyMsg = emptyMessage || t('analytics.chart.defaultEmpty');
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenKeys.has(s.key)),
    [series, hiddenKeys]
  );

  const toggleSeries = (key: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else if (next.size < series.length - 1) {
        next.add(key);
      }
      return next;
    });
  };

  const hasAnyNonZero = useMemo(() => {
    if (!data || data.length === 0) return false;
    return data.some((d) => series.some((s) => Number(d[s.key] || 0) > 0));
  }, [data, series]);

  const width = 760;
  const padL = 54;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const baselineY = padT + plotH;

  const maxValue = useMemo(() => {
    let m = 0;
    for (const d of data) {
      for (const s of visibleSeries) {
        const val = Number(d[s.key] || 0);
        if (val > m) m = val;
      }
    }
    return m > 0 ? Math.ceil(m * 1.15) : 1000;
  }, [data, visibleSeries]);

  const yTicks = useMemo(() => {
    const steps = 4;
    return Array.from({ length: steps + 1 }, (_, i) => {
      const ratio = i / steps;
      const val = Math.round(maxValue * (1 - ratio));
      const y = padT + plotH * ratio;
      return { val, y };
    });
  }, [maxValue, padT, plotH]);

  const xPositions = useMemo(() => {
    if (data.length <= 1) return data.map(() => padL + plotW / 2);
    return data.map((_, idx) => padL + (idx / (data.length - 1)) * plotW);
  }, [data, padL, plotW]);

  const labelStep = useMemo(() => {
    if (data.length <= 8) return 1;
    if (data.length <= 16) return 2;
    if (data.length <= 35) return Math.ceil(data.length / 7);
    return Math.ceil(data.length / 8);
  }, [data.length]);

  const activeIndex = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < data.length ? hoverIdx : null;
  const activeDatum = activeIndex !== null ? data[activeIndex] : null;
  const activeX = activeIndex !== null ? xPositions[activeIndex] : null;

  return (
    <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800/80 pb-3.5">
        <div>
          <h3 className="text-sm sm:text-base font-bold text-white font-display">{title}</h3>
          <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>
        </div>

        {/* Interactive Legend */}
        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          {series.map((s) => {
            const isHidden = hiddenKeys.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border transition-opacity whitespace-nowrap shrink-0 ${
                  isHidden
                    ? 'opacity-40 border-slate-800 bg-slate-900/40 text-slate-400'
                    : 'border-slate-800 bg-[#0a0f1a] text-slate-200 hover:border-slate-700'
                }`}
              >
                <span
                  className="w-2.5 h-2.5 rounded-sm shrink-0"
                  style={{ backgroundColor: s.color }}
                />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {loading ? (
        <div className="h-[270px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 animate-pulse flex items-center justify-center text-xs text-slate-500">
          {t('analytics.chart.aggregating')}
        </div>
      ) : error ? (
        <div className="h-[270px] rounded-xl bg-red-950/20 border border-red-900/50 flex flex-col items-center justify-center gap-3 text-center px-4">
          <AlertCircle className="w-6 h-6 text-red-400" />
          <div className="text-xs text-red-200 max-w-md">{error}</div>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('analytics.chart.retry')}</span>
            </button>
          )}
        </div>
      ) : data.length === 0 || !hasAnyNonZero ? (
        <div className="h-[250px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 flex flex-col items-center justify-center gap-2 text-center px-4">
          <BarChart3 className="w-6 h-6 text-slate-500" />
          <div className="text-xs font-semibold text-slate-300">{t('analytics.chart.noActivityTitle')}</div>
          <div className="text-[11px] text-slate-400 max-w-md">{resolvedEmptyMsg}</div>
        </div>
      ) : (
        <div className="relative select-none" onMouseLeave={() => setHoverIdx(null)}>
          <svg
            key={String(animationKey)}
            viewBox={`0 0 ${width} ${height}`}
            className="w-full h-auto overflow-visible"
            role="img"
            aria-label={title}
          >
            <defs>
              <filter id={`glow-${uid}`} x="-10%" y="-20%" width="120%" height="140%">
                <feGaussianBlur stdDeviation="2.5" result="coloredBlur" />
                <feMerge>
                  <feMergeNode in="coloredBlur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              {series.map((s) => (
                <linearGradient key={s.key} id={`grad-${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity={s.gradientStartOpacity ?? (s.isPrimary ? 0.28 : 0.14)} />
                  <stop offset="100%" stopColor={s.color} stopOpacity={0.01} />
                </linearGradient>
              ))}
            </defs>

            {/* Horizontal Grid Lines & Y-Axis Ticks */}
            {yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={tick.y}
                  x2={width - padR}
                  y2={tick.y}
                  stroke="#1e293b"
                  strokeDasharray={idx === yTicks.length - 1 ? undefined : '3 4'}
                  strokeWidth="1"
                />
                <text
                  x={padL - 8}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  className="fill-slate-400 text-[10px] font-mono tabular-nums"
                >
                  {formatCompactCurrency(tick.val, currency, language)}
                </text>
              </g>
            ))}

            {/* Shaded Areas */}
            {visibleSeries.map((s, sIdx) => {
              const pts: Point2D[] = data.map((d, idx) => {
                const v = Math.max(0, Number(d[s.key] || 0));
                const y = baselineY - (v / maxValue) * plotH;
                return { x: xPositions[idx], y };
              });
              const areaD = buildSmoothAreaPath(pts, baselineY, padT, baselineY);
              return (
                <path
                  key={`area-${s.key}`}
                  d={areaD}
                  fill={`url(#grad-${uid}-${s.key})`}
                  className="aurum-chart-area"
                  style={{ animationDelay: `${sIdx * 80}ms` }}
                />
              );
            })}

            {/* Lines */}
            {visibleSeries.map((s, sIdx) => {
              const pts: Point2D[] = data.map((d, idx) => {
                const v = Math.max(0, Number(d[s.key] || 0));
                const y = baselineY - (v / maxValue) * plotH;
                return { x: xPositions[idx], y };
              });
              const lineD = buildSmoothLinePath(pts, padT, baselineY);
              return (
                <path
                  key={`line-${s.key}`}
                  d={lineD}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={s.isPrimary ? 2.5 : 2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  pathLength={1}
                  filter={s.isPrimary ? `url(#glow-${uid})` : undefined}
                  className="aurum-chart-line"
                  style={{ animationDelay: `${sIdx * 90}ms` }}
                />
              );
            })}

            {/* X-Axis Labels */}
            {data.map((d, idx) => {
              const isEdge = idx === 0 || idx === data.length - 1;
              if (!isEdge && idx % labelStep !== 0) return null;
              const locLabel = formatAnalyticsBucketLabel(d.bucket, d.label, language);
              return (
                <text
                  key={`x-${d.bucket}`}
                  x={xPositions[idx]}
                  y={height - 8}
                  textAnchor={idx === 0 ? 'start' : idx === data.length - 1 ? 'end' : 'middle'}
                  className="fill-slate-400 text-[10px] font-mono"
                >
                  {locLabel}
                </text>
              );
            })}

            {/* Active Crosshair + Dots */}
            {activeIndex !== null && activeX !== null && activeDatum && (
              <g>
                <line
                  x1={activeX}
                  y1={padT}
                  x2={activeX}
                  y2={baselineY}
                  stroke="#d6b36a"
                  strokeOpacity="0.45"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                {visibleSeries.map((s) => {
                  const val = Math.max(0, Number(activeDatum[s.key] || 0));
                  const cy = baselineY - (val / maxValue) * plotH;
                  return (
                    <circle
                      key={`dot-${s.key}`}
                      cx={activeX}
                      cy={cy}
                      r={4.2}
                      fill="#0c121e"
                      stroke={s.color}
                      strokeWidth="2.5"
                    />
                  );
                })}
              </g>
            )}

            {/* Invisible Hover Hit Targets */}
            {data.map((d, idx) => {
              const colW = data.length > 1 ? plotW / data.length : plotW;
              const rectX = Math.max(padL, xPositions[idx] - colW / 2);
              const locLabel = formatAnalyticsBucketLabel(d.bucket, d.label, language);
              return (
                <rect
                  key={`hit-${d.bucket}`}
                  x={rectX}
                  y={padT}
                  width={colW}
                  height={plotH}
                  fill="transparent"
                  className="cursor-crosshair focus:outline-none"
                  tabIndex={0}
                  aria-label={`${locLabel}: ${visibleSeries
                    .map((s) => `${s.label} ${formatVal(Number(d[s.key] || 0))}`)
                    .join(', ')}`}
                  onMouseEnter={() => setHoverIdx(idx)}
                  onFocus={() => setHoverIdx(idx)}
                  onClick={() => setHoverIdx(idx)}
                />
              );
            })}
          </svg>

          {/* Interactive Floating Tooltip */}
          {activeIndex !== null && activeDatum && activeX !== null && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-[210px] rounded-xl bg-[#0a0f1a]/95 border border-slate-700/90 shadow-2xl p-3 text-xs backdrop-blur-sm"
              style={{
                left: activeX > width * 0.62 ? undefined : `${Math.min(72, Math.max(4, (activeX / width) * 100))}%`,
                right: activeX > width * 0.62 ? `${Math.min(68, Math.max(4, ((width - activeX) / width) * 100))}%` : undefined,
              }}
            >
              <div className="text-[11px] font-mono font-semibold text-[#e7c985] border-b border-slate-800 pb-1.5 mb-2">
                {formatAnalyticsBucketLabel(activeDatum.bucket, activeDatum.label, language)} ({activeDatum.bucket})
              </div>
              <div className="space-y-1.5">
                {visibleSeries.map((s) => (
                  <div key={s.key} className="flex items-center justify-between gap-4">
                    <span className="flex items-center gap-1.5 text-slate-300 text-[11px]">
                      <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: s.color }} />
                      <span>{s.label}</span>
                    </span>
                    <span className="font-mono font-semibold text-white tabular-nums text-[11px]">
                      {formatVal(Number(activeDatum[s.key] || 0))}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
