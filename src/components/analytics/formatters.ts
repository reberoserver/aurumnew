import {
  MARKET_CONFIG,
  SupportedLanguage,
  formatCurrency as formatMarketCurrency,
  getLocaleForLanguage,
} from '../../config/market.ts';

export function formatCurrency(
  amount: number,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  return formatMarketCurrency(amount, currency, language);
}

export function formatRwf(
  amount: number,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  return formatMarketCurrency(amount, currency, language);
}

export function formatCompactCurrency(
  amount: number,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const isUsd = norm === 'USD';
  const rawMajor = Number.isFinite(amount) ? (isUsd ? amount / 100 : Math.round(amount)) : 0;
  const abs = Math.abs(rawMajor);
  const sign = rawMajor < 0 ? '-' : '';
  const suffixB = language === 'fr' || language === 'ln' ? 'Md' : 'B';

  let core: string;
  if (abs >= 1_000_000_000) {
    core = `${sign}${(abs / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}${suffixB}`;
  } else if (abs >= 1_000_000) {
    core = `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  } else if (abs >= 1_000) {
    core = `${sign}${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  } else if (isUsd) {
    core = Number.isInteger(abs) ? `${sign}${abs}` : `${sign}${abs.toFixed(2)}`;
  } else {
    core = `${Math.round(rawMajor)}`;
  }

  if (isUsd) {
    return core.startsWith('-') ? `-$${core.slice(1)}` : `$${core}`;
  }
  return `${core} ${norm === 'CDF' ? 'FC' : norm}`;
}

export function formatCompactRwf(
  amount: number,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  return formatCompactCurrency(amount, currency, language);
}

export function formatDateTime(
  dateInput: string | number | Date | null | undefined,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  if (!dateInput) return '—';
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return String(dateInput);
  return new Intl.DateTimeFormat(getLocaleForLanguage(language), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(dt);
}

export function formatAnalyticsBucketLabel(
  bucket: string | undefined,
  fallbackLabel: string,
  language: SupportedLanguage
): string {
  if (!bucket) return fallbackLabel;
  const locale = getLocaleForLanguage(language);
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(bucket.trim());
  if (ymMatch) {
    const dt = new Date(Date.UTC(Number(ymMatch[1]), Number(ymMatch[2]) - 1, 1));
    return new Intl.DateTimeFormat(locale, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(dt);
  }
  const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bucket.trim());
  if (ymdMatch) {
    const dt = new Date(Date.UTC(Number(ymdMatch[1]), Number(ymdMatch[2]) - 1, Number(ymdMatch[3])));
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(dt);
  }
  return fallbackLabel;
}

export function usePrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Generates a smooth monotone SVG cubic bezier path that clamps control points
 * horizontally/vertically so values never dip below the chart baseline.
 */
export function buildSmoothLinePath(points: Point2D[], minY: number, maxY: number): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;

  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];

    const dx = p2.x - p1.x;
    const c1x = p1.x + dx * 0.35;
    const c2x = p2.x - dx * 0.35;

    let c1y = p1.y + ((p2.y - p0.y) / 6);
    let c2y = p2.y - ((p3.y - p1.y) / 6);

    // Prevent overshoot above peak or below zero baseline
    const segMin = Math.min(p1.y, p2.y);
    const segMax = Math.max(p1.y, p2.y);
    c1y = Math.max(minY, Math.min(maxY, Math.max(segMin, Math.min(segMax, c1y))));
    c2y = Math.max(minY, Math.min(maxY, Math.max(segMin, Math.min(segMax, c2y))));

    d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

export function buildSmoothAreaPath(points: Point2D[], baselineY: number, minY: number, maxY: number): string {
  if (points.length === 0) return '';
  const line = buildSmoothLinePath(points, minY, maxY);
  const last = points[points.length - 1];
  const first = points[0];
  return `${line} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`;
}
