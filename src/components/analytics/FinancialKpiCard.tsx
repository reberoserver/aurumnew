import React from 'react';
import { LucideIcon } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

export type KpiTone = 'gold' | 'emerald' | 'blue' | 'purple' | 'amber' | 'slate';

interface FinancialKpiCardProps {
  label: string;
  valueText: string;
  unitLabel?: string;
  subtitle: string;
  periodDeltaText?: string;
  tone?: KpiTone;
  icon?: LucideIcon;
  loading?: boolean;
}

const TONE_MAP: Record<KpiTone, { text: string; iconBg: string; iconColor: string; borderHover: string }> = {
  gold: {
    text: 'text-[#e7c985]',
    iconBg: 'bg-[#d6b36a]/10 border-[#d6b36a]/30',
    iconColor: 'text-[#e7c985]',
    borderHover: 'hover:border-[#d6b36a]/40',
  },
  emerald: {
    text: 'text-emerald-400',
    iconBg: 'bg-emerald-500/10 border-emerald-500/25',
    iconColor: 'text-emerald-400',
    borderHover: 'hover:border-emerald-500/40',
  },
  blue: {
    text: 'text-sky-400',
    iconBg: 'bg-sky-500/10 border-sky-500/25',
    iconColor: 'text-sky-400',
    borderHover: 'hover:border-sky-500/40',
  },
  purple: {
    text: 'text-purple-400',
    iconBg: 'bg-purple-500/10 border-purple-500/25',
    iconColor: 'text-purple-400',
    borderHover: 'hover:border-purple-500/40',
  },
  amber: {
    text: 'text-amber-300',
    iconBg: 'bg-amber-500/10 border-amber-500/25',
    iconColor: 'text-amber-300',
    borderHover: 'hover:border-amber-500/40',
  },
  slate: {
    text: 'text-white',
    iconBg: 'bg-slate-800/80 border-slate-700',
    iconColor: 'text-slate-300',
    borderHover: 'hover:border-slate-700',
  },
};

export const FinancialKpiCard: React.FC<FinancialKpiCardProps> = ({
  label,
  valueText,
  unitLabel,
  subtitle,
  periodDeltaText,
  tone = 'slate',
  icon: Icon,
  loading,
}) => {
  const { t } = useLanguage();
  const styles = TONE_MAP[tone];

  if (loading) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={t('common.loading')}
        className="p-4 sm:p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-2.5 animate-pulse"
      >
        <div className="h-3 w-2/3 rounded bg-slate-800" />
        <div className="h-7 w-4/5 rounded bg-slate-800" />
        <div className="h-2.5 w-1/2 rounded bg-slate-800/80" />
      </div>
    );
  }

  return (
    <div
      className={`p-4 sm:p-5 rounded-2xl bg-[#101827] border border-slate-800 ${styles.borderHover} transition-colors flex flex-col justify-between gap-2`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-xs font-medium text-slate-400 leading-snug">{label}</span>
        {Icon && (
          <div className={`w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 ${styles.iconBg}`}>
            <Icon className={`w-3.5 h-3.5 ${styles.iconColor}`} />
          </div>
        )}
      </div>

      <div className={`text-xl sm:text-2xl font-extrabold font-mono tabular-nums tracking-tight ${styles.text}`}>
        {valueText}
        {unitLabel && <span className="text-[11px] font-semibold text-slate-400 ml-1">{unitLabel}</span>}
      </div>

      <div className="space-y-0.5 pt-0.5">
        <div className="text-[11px] text-slate-400 leading-snug">{subtitle}</div>
        {periodDeltaText && (
          <div className="text-[11px] font-mono text-slate-300 tabular-nums">{periodDeltaText}</div>
        )}
      </div>
    </div>
  );
};
