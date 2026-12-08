import React, { useState } from 'react';
import { AnalyticsRangeKey, AnalyticsRangeParams } from '../../types.ts';
import { Calendar, RotateCcw } from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext.tsx';

interface ChartDateFilterProps {
  value: AnalyticsRangeParams;
  startDateDisplay?: string;
  endDateDisplay?: string;
  loading?: boolean;
  onChange: (next: AnalyticsRangeParams) => void;
  onReplay?: () => void;
}

const PRESET_KEYS: AnalyticsRangeKey[] = ['7d', '30d', '90d', '12m', 'custom'];

export const ChartDateFilter: React.FC<ChartDateFilterProps> = ({
  value,
  startDateDisplay,
  endDateDisplay,
  loading,
  onChange,
  onReplay,
}) => {
  const { t, formatDate } = useLanguage();
  const defaultEnd = new Date().toISOString().slice(0, 10);
  const defaultStart = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);

  const [customStart, setCustomStart] = useState(value.startDate || defaultStart);
  const [customEnd, setCustomEnd] = useState(value.endDate || defaultEnd);
  const [validationErrorKey, setValidationErrorKey] = useState<string | null>(null);

  const handlePresetClick = (key: AnalyticsRangeKey) => {
    setValidationErrorKey(null);
    if (key === 'custom') {
      onChange({ range: 'custom', startDate: customStart, endDate: customEnd });
    } else {
      onChange({ range: key });
    }
  };

  const handleApplyCustom = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customStart || !customEnd) {
      setValidationErrorKey('analytics.filter.errMissingDates');
      return;
    }
    if (customStart > customEnd) {
      setValidationErrorKey('analytics.filter.errStartAfterEnd');
      return;
    }
    setValidationErrorKey(null);
    onChange({ range: 'custom', startDate: customStart, endDate: customEnd });
  };

  return (
    <div className="flex flex-col items-stretch sm:items-end gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={t('analytics.filter.ariaLabel')}
          className="inline-flex items-center p-0.5 rounded-xl bg-[#0a0f1a] border border-slate-800"
        >
          {PRESET_KEYS.map((key) => {
            const active = value.range === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={loading}
                onClick={() => handlePresetClick(key)}
                className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[#1a2438] text-[#e7c985] border border-[#d6b36a]/40'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {t(`analytics.range.${key}`)}
              </button>
            );
          })}
        </div>

        {onReplay && (
          <button
            type="button"
            onClick={onReplay}
            disabled={loading}
            title={t('analytics.filter.replayTitle')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold rounded-xl bg-[#0a0f1a] border border-slate-800 text-slate-300 hover:text-white hover:border-slate-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5 text-[#d6b36a]" />
            <span>{t('analytics.filter.replay')}</span>
          </button>
        )}
      </div>

      {value.range === 'custom' ? (
        <form onSubmit={handleApplyCustom} className="flex flex-wrap items-center gap-2 text-[11px]">
          <label className="flex items-center gap-1.5 text-slate-400">
            <Calendar className="w-3.5 h-3.5 text-[#d6b36a]" />
            <input
              type="date"
              value={customStart}
              onChange={(e) => setCustomStart(e.target.value)}
              aria-label={t('analytics.filter.startDateLabel')}
              className="px-2.5 py-1 rounded-lg bg-[#0a0f1a] border border-slate-700 text-slate-200 font-mono focus:outline-none focus:border-[#d6b36a]"
            />
          </label>
          <span className="text-slate-500">{t('analytics.filter.to')}</span>
          <input
            type="date"
            value={customEnd}
            onChange={(e) => setCustomEnd(e.target.value)}
            aria-label={t('analytics.filter.endDateLabel')}
            className="px-2.5 py-1 rounded-lg bg-[#0a0f1a] border border-slate-700 text-slate-200 font-mono focus:outline-none focus:border-[#d6b36a]"
          />
          <button
            type="submit"
            disabled={loading}
            className="px-3 py-1 rounded-lg font-semibold bg-[#d6b36a] text-slate-950 hover:bg-[#e7c985] transition-colors whitespace-nowrap shrink-0"
          >
            {t('analytics.applyBtn')}
          </button>
        </form>
      ) : (
        startDateDisplay &&
        endDateDisplay && (
          <div className="text-[11px] font-mono text-slate-400 tabular-nums">
            {t('analytics.filter.windowRange', {
              start: formatDate(startDateDisplay, { timeZone: 'UTC' }),
              end: formatDate(endDateDisplay, { timeZone: 'UTC' }),
            })}
          </div>
        )
      )}

      {validationErrorKey && <div className="text-[11px] text-red-400">{t(validationErrorKey)}</div>}
    </div>
  );
};
