import React, { useMemo, useState } from 'react';
import { WalletDistributionSegment } from '../../types.ts';
import { formatCompactCurrency } from './formatters.ts';
import { PieChart } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

interface WalletDistributionChartProps {
  title: string;
  subtitle: string;
  totalRwf: number;
  currency?: string;
  centerLabel?: string;
  segments: WalletDistributionSegment[];
  animationKey: number | string;
  loading?: boolean;
  footnote?: string;
}

export const WalletDistributionChart: React.FC<WalletDistributionChartProps> = ({
  title,
  subtitle,
  totalRwf,
  currency = 'USD',
  centerLabel,
  segments,
  animationKey,
  loading,
  footnote,
}) => {
  const { t, language, formatMoney } = useLanguage();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const resolvedCenterLabel = centerLabel || t('analytics.dist.defaultCenter');

  const getSegmentLabel = (seg: WalletDistributionSegment): string => {
    const key = `analytics.segment.${seg.key}`;
    const translated = t(key);
    return translated !== key ? translated : seg.label;
  };

  const radius = 64;
  const strokeW = 20;
  const circ = 2 * Math.PI * radius;

  const arcs = useMemo(() => {
    const positiveTotal = segments.reduce((s, seg) => s + Math.max(0, seg.amountRwf), 0);
    if (positiveTotal <= 0) return [];
    let accumulated = 0;
    return segments
      .filter((seg) => seg.amountRwf > 0)
      .map((seg, idx) => {
        const fraction = seg.amountRwf / positiveTotal;
        const dashLen = Math.max(2, fraction * circ);
        const offset = -accumulated;
        accumulated += fraction * circ;
        return {
          ...seg,
          dashLen,
          offset,
          delayMs: idx * 80,
        };
      });
  }, [segments, circ]);

  const activeSegment = activeKey ? segments.find((s) => s.key === activeKey) || null : null;

  return (
    <div className="p-5 sm:p-6 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col justify-between gap-5">
      <div className="border-b border-slate-800/80 pb-3.5">
        <h3 className="text-sm sm:text-base font-bold text-white font-display">{title}</h3>
        <p className="text-xs text-slate-400 mt-0.5">{subtitle}</p>
      </div>

      {loading ? (
        <div className="h-[220px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 animate-pulse flex items-center justify-center text-xs text-slate-500">
          {t('analytics.dist.loading')}
        </div>
      ) : totalRwf <= 0 ? (
        <div className="h-[210px] rounded-xl bg-[#0a0f1a] border border-slate-800/70 flex flex-col items-center justify-center gap-2 text-center px-4">
          <PieChart className="w-5 h-5 text-slate-500" />
          <div className="text-xs font-semibold text-slate-300">{t('analytics.dist.zeroTitle')}</div>
          <div className="text-[11px] text-slate-400">
            {t('analytics.dist.zeroBody', { amount: formatMoney(0, currency) })}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 items-center">
          <div className="sm:col-span-5 flex items-center justify-center">
            <div className="relative w-44 h-44 flex items-center justify-center">
              <svg
                key={String(animationKey)}
                viewBox="0 0 176 176"
                className="w-44 h-44 -rotate-90"
                role="img"
                aria-label={title}
              >
                <circle
                  cx="88"
                  cy="88"
                  r={radius}
                  fill="none"
                  stroke="#1e293b"
                  strokeWidth={strokeW}
                />
                {arcs.map((a) => {
                  const isActive = activeKey === a.key;
                  return (
                    <circle
                      key={a.key}
                      cx="88"
                      cy="88"
                      r={radius}
                      fill="none"
                      stroke={a.color}
                      strokeWidth={isActive ? strokeW + 4 : strokeW}
                      strokeDasharray={`${a.dashLen} ${circ}`}
                      strokeDashoffset={a.offset}
                      className="aurum-donut-segment cursor-pointer transition-all"
                      style={
                        {
                          '--donut-circ': `${circ}`,
                          '--donut-offset': `${a.offset}`,
                          animationDelay: `${a.delayMs}ms`,
                          opacity: activeKey && !isActive ? 0.45 : 1,
                        } as React.CSSProperties
                      }
                      onMouseEnter={() => setActiveKey(a.key)}
                      onMouseLeave={() => setActiveKey(null)}
                      onClick={() => setActiveKey((prev) => (prev === a.key ? null : a.key))}
                    />
                  );
                })}
              </svg>

              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center px-4">
                <span className="text-[10px] font-medium text-slate-400 uppercase tracking-wider leading-tight">
                  {activeSegment ? getSegmentLabel(activeSegment) : resolvedCenterLabel}
                </span>
                <span className="text-base font-extrabold text-white font-mono tabular-nums mt-0.5">
                  {formatCompactCurrency(activeSegment ? activeSegment.amountRwf : totalRwf, currency, language)}
                </span>
                {activeSegment && (
                  <span className="text-[10px] font-mono text-[#e7c985] tabular-nums">
                    {activeSegment.percentage.toFixed(1)}%
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="sm:col-span-7 space-y-2.5">
            {segments.map((seg) => {
              const isActive = activeKey === seg.key;
              return (
                <div
                  key={seg.key}
                  onMouseEnter={() => setActiveKey(seg.key)}
                  onMouseLeave={() => setActiveKey(null)}
                  className={`p-3 rounded-xl border transition-colors cursor-default ${
                    isActive
                      ? 'bg-[#0a0f1a] border-slate-700'
                      : 'bg-[#0a0f1a]/80 border-slate-800/80'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2 text-slate-200 font-medium">
                      <span
                        className="w-2.5 h-2.5 rounded-sm shrink-0"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span>{getSegmentLabel(seg)}</span>
                    </span>
                    <span className="font-mono font-bold text-white tabular-nums">
                      {formatMoney(seg.amountRwf, currency)}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center gap-2.5">
                    <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-500"
                        style={{
                          width: `${Math.min(100, Math.max(0, seg.percentage))}%`,
                          backgroundColor: seg.color,
                        }}
                      />
                    </div>
                    <span className="text-[11px] font-mono text-slate-400 tabular-nums w-12 text-right">
                      {seg.percentage.toFixed(1)}%
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {footnote && (
        <div className="text-[11px] text-slate-400 border-t border-slate-800/80 pt-3 leading-relaxed">
          {footnote}
        </div>
      )}
    </div>
  );
};
