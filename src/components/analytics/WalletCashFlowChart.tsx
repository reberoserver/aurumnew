import React, { useMemo, useState } from 'react';
import { formatAnalyticsBucketLabel, formatCompactCurrency } from './formatters.ts';
import { BarChart2 } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

export interface GroupedBarSeries {
  key: string;
  countKey?: string;
  label: string;
  color: string;
  totalAmountRwf: number;
  totalTxCount: number;
  note?: string;
}

export interface GroupedBarDatum {
  bucket: string;
  label: string;
  [key: string]: string | number;
}

interface WalletCashFlowChartProps {
  title: string;
  subtitle: string;
  data: GroupedBarDatum[];
  series: GroupedBarSeries[];
  animationKey: number | string;
  currency?: string;
  loading?: boolean;
  emptyMessage?: string;
}

export const WalletCashFlowChart: React.FC<WalletCashFlowChartProps> = ({
  title,
  subtitle,
  data,
  series,
  animationKey,
  currency = 'USD',
  loading,
  emptyMessage,
}) => {
  const { t, language, formatMoney, formatNumber } = useLanguage();
  const resolvedEmptyMsg = emptyMessage || t('analytics.cashflow.defaultEmpty');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  // Compress buckets if daily range > 14 days so grouped bars stay wide, legible, and clean
  const displayData = useMemo<GroupedBarDatum[]>(() => {
    if (data.length <= 14) {
      return data.map((d): GroupedBarDatum => ({
        ...d,
        label: formatAnalyticsBucketLabel(d.bucket, d.label, language),
      }));
    }
    const chunkSize = Math.ceil(data.length / 10);
    const out: GroupedBarDatum[] = [];
    for (let i = 0; i < data.length; i += chunkSize) {
      const slice = data.slice(i, i + chunkSize);
      const firstLabel = formatAnalyticsBucketLabel(slice[0].bucket, slice[0].label, language);
      const lastLabel = formatAnalyticsBucketLabel(
        slice[slice.length - 1].bucket,
        slice[slice.length - 1].label,
        language
      );
      const merged: GroupedBarDatum = {
        bucket: slice.length > 1 ? `${slice[0].bucket}..${slice[slice.length - 1].bucket}` : slice[0].bucket,
        label: slice.length > 1 ? `${firstLabel}–${lastLabel}` : firstLabel,
      };
      for (const s of series) {
        merged[s.key] = slice.reduce((acc, item) => acc + Number(item[s.key] || 0), 0);
        if (s.countKey) {
          merged[s.countKey] = slice.reduce((acc, item) => acc + Number(item[s.countKey!] || 0), 0);
        }
      }
      out.push(merged);
    }
    return out;
  }, [data, series, language]);

  const maxValue = useMemo(() => {
    let m = 0;
    for (const d of displayData) {
      for (const s of series) {
        const v = Number(d[s.key] || 0);
        if (v > m) m = v;
      }
    }
    return m > 0 ? Math.ceil(m * 1.15) : 1000;
  }, [displayData, series]);

  const hasData = useMemo(
    () => series.some((s) => s.totalAmountRwf > 0 || s.totalTxCount > 0),
    [series]
  );

  const width = 680;
  const height = 240;
  const padL = 52;
  const padR = 14;
  const padT = 14;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const baselineY = padT + plotH;

  const yTicks = [1, 0.75, 0.5, 0.25, 0].map((ratio) => ({
    val: Math.round(maxValue * ratio),
    y: baselineY - ratio * plotH,
  }));

  const activeDatum = hoverIdx !== null && hoverIdx < displayData.length ? displayData[hoverIdx] : null;

  return (
    <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
      <div className="border-b border-slate-800/80 pb-3.5">
        <h3 className="text-sm sm:text-base font-bold text-white font-display">{title}</h3>
        <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>
      </div>

      {/* Category Totals Summary Grid (Amount + Exact Tx Count) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {series.map((s) => (
          <div key={s.key} className="p-3 rounded-xl bg-[#0a0f1a] border border-slate-800/90 space-y-1">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: s.color }} />
              <span className="truncate">{s.label}</span>
            </div>
            <div className="text-sm font-bold text-white font-mono tabular-nums">
              {formatMoney(s.totalAmountRwf, currency)}
            </div>
            <div className="text-[10px] font-mono text-slate-400 tabular-nums">
              {formatNumber(s.totalTxCount)}{' '}
              {s.totalTxCount === 1 ? t('analytics.cashflow.txSingular') : t('analytics.cashflow.txPlural')}
              {s.note ? ` · ${s.note}` : ''}
            </div>
          </div>
        ))}
      </div>

      {loading ? (
        <div className="h-[220px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 animate-pulse flex items-center justify-center text-xs text-slate-500">
          {t('analytics.cashflow.loading')}
        </div>
      ) : !hasData ? (
        <div className="h-[210px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 flex flex-col items-center justify-center gap-2 text-center px-4">
          <BarChart2 className="w-5 h-5 text-slate-500" />
          <div className="text-xs font-semibold text-slate-300">{t('analytics.cashflow.noEventsTitle')}</div>
          <div className="text-[11px] text-slate-400 max-w-sm">{resolvedEmptyMsg}</div>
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
            {yTicks.map((tick, idx) => (
              <g key={idx}>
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
                  {formatCompactCurrency(tick.val, currency, language)}
                </text>
              </g>
            ))}

            {displayData.map((d, gIdx) => {
              const groupW = plotW / Math.max(1, displayData.length);
              const innerW = Math.min(groupW * 0.78, 56);
              const groupStartX = padL + gIdx * groupW + (groupW - innerW) / 2;
              const barGap = 2;
              const barW = Math.max(3, (innerW - barGap * (series.length - 1)) / series.length);
              const isHovered = hoverIdx === gIdx;

              return (
                <g
                  key={d.bucket}
                  onMouseEnter={() => setHoverIdx(gIdx)}
                  onFocus={() => setHoverIdx(gIdx)}
                  tabIndex={0}
                  className="cursor-pointer focus:outline-none"
                >
                  {isHovered && (
                    <rect
                      x={padL + gIdx * groupW + 2}
                      y={padT}
                      width={Math.max(4, groupW - 4)}
                      height={plotH}
                      rx={4}
                      fill="#1e293b"
                      fillOpacity={0.35}
                    />
                  )}
                  {series.map((s, sIdx) => {
                    const val = Math.max(0, Number(d[s.key] || 0));
                    const barH = val > 0 ? Math.max(3, (val / maxValue) * plotH) : 0;
                    const x = groupStartX + sIdx * (barW + barGap);
                    const y = baselineY - barH;
                    return (
                      <rect
                        key={s.key}
                        x={x}
                        y={y}
                        width={barW}
                        height={barH}
                        rx={2}
                        fill={s.color}
                        fillOpacity={isHovered ? 1 : 0.88}
                        className="aurum-chart-bar"
                        style={{ animationDelay: `${gIdx * 24 + sIdx * 20}ms` }}
                      />
                    );
                  })}
                  <text
                    x={padL + gIdx * groupW + groupW / 2}
                    y={height - 8}
                    textAnchor="middle"
                    className="fill-slate-400 text-[9px] font-mono"
                  >
                    {d.label}
                  </text>
                </g>
              );
            })}
          </svg>

          {activeDatum && hoverIdx !== null && (
            <div
              className="pointer-events-none absolute top-2 z-20 min-w-[210px] rounded-xl bg-[#0a0f1a]/95 border border-slate-700/90 shadow-2xl p-3 text-xs backdrop-blur-sm"
              style={{
                left: hoverIdx > displayData.length / 2 ? undefined : '14%',
                right: hoverIdx > displayData.length / 2 ? '8%' : undefined,
              }}
            >
              <div className="text-[11px] font-mono font-semibold text-[#e7c985] border-b border-slate-800 pb-1.5 mb-2">
                {activeDatum.label}
              </div>
              <div className="space-y-1.5">
                {series.map((s) => {
                  const amt = Number(activeDatum[s.key] || 0);
                  const cnt = s.countKey ? Number(activeDatum[s.countKey] || 0) : null;
                  return (
                    <div key={s.key} className="flex items-center justify-between gap-3">
                      <span className="flex items-center gap-1.5 text-slate-300 text-[11px]">
                        <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: s.color }} />
                        <span>{s.label}</span>
                      </span>
                      <span className="font-mono font-semibold text-white tabular-nums text-[11px]">
                        {formatMoney(amt, currency)}
                        {cnt !== null ? ` (${formatNumber(cnt)})` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
