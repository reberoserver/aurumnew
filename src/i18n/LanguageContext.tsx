import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  MARKET_CONFIG,
  SupportedLanguage,
  formatCurrency,
  getLocaleForLanguage,
} from '../config/market.ts';
import { TRANSLATIONS } from './translations.ts';
import { api, getStoredToken, setApiLanguage } from '../api.ts';

const LANG_STORAGE_KEY = 'aurum_ui_lang';

export interface SetLanguageOptions {
  syncBackend?: boolean;
}

interface LanguageContextValue {
  language: SupportedLanguage;
  locale: string;
  setLanguage: (lang: SupportedLanguage, opts?: SetLanguageOptions) => void;
  hydrateUserLanguage: (preferred?: string | null) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  formatMoney: (amount: number | string | null | undefined, currency?: string) => string;
  formatNumber: (value: number | string | null | undefined) => string;
  formatDate: (value: string | number | Date | null | undefined, opts?: Intl.DateTimeFormatOptions) => string;
  formatDateTime: (value: string | number | Date | null | undefined, opts?: Intl.DateTimeFormatOptions) => string;
  tStatus: (status?: string | null) => string;
  tTxType: (txType?: string | null) => string;
  tRole: (role?: string | null) => string;
}

export function normalizeSupportedLanguage(raw?: unknown): SupportedLanguage | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'fr' || trimmed === 'ln' || trimmed === 'en') {
    return trimmed;
  }
  const base = trimmed.split(/[-_]/)[0];
  if (base === 'fr' || base === 'ln' || base === 'en') {
    return base;
  }
  return null;
}

function getInitialLanguage(): SupportedLanguage {
  if (typeof window === 'undefined') return MARKET_CONFIG.defaultLanguage;
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    const normalized = normalizeSupportedLanguage(saved);
    if (normalized) {
      setApiLanguage(normalized);
      return normalized;
    }
  } catch {
    // ignore storage errors
  }
  setApiLanguage(MARKET_CONFIG.defaultLanguage);
  return MARKET_CONFIG.defaultLanguage;
}

function formatFallbackCode(code: string): string {
  return code
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const LanguageContext = createContext<LanguageContextValue>({
  language: MARKET_CONFIG.defaultLanguage,
  locale: getLocaleForLanguage(MARKET_CONFIG.defaultLanguage),
  setLanguage: () => {},
  hydrateUserLanguage: () => {},
  t: (key) => key,
  formatMoney: (amount, currency) => formatCurrency(amount, currency, MARKET_CONFIG.defaultLanguage),
  formatNumber: (v) => String(v ?? 0),
  formatDate: (v) => (v ? String(v) : '—'),
  formatDateTime: (v) => (v ? String(v) : '—'),
  tStatus: (s) => (s ? formatFallbackCode(s) : '—'),
  tTxType: (s) => (s ? formatFallbackCode(s) : '—'),
  tRole: (s) => (s ? formatFallbackCode(s) : '—'),
});

export const LanguageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [language, setLanguageState] = useState<SupportedLanguage>(getInitialLanguage);
  const locale = getLocaleForLanguage(language);

  // Sync API request header synchronously when language updates
  setApiLanguage(language);

  const persistLocalLanguage = useCallback((lang: SupportedLanguage) => {
    setApiLanguage(lang);
    try {
      localStorage.setItem(LANG_STORAGE_KEY, lang);
    } catch {
      // ignore storage errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
    }
  }, []);

  const setLanguage = useCallback(
    (lang: SupportedLanguage, opts?: SetLanguageOptions) => {
      const normalized = normalizeSupportedLanguage(lang) || MARKET_CONFIG.defaultLanguage;
      setLanguageState(normalized);
      persistLocalLanguage(normalized);

      if (opts?.syncBackend !== false && typeof window !== 'undefined' && getStoredToken()) {
        api.updatePreferredLanguage(normalized).catch(() => {
          // Non-fatal: keep responsive local switch even if offline
        });
      }
    },
    [persistLocalLanguage]
  );

  const hydrateUserLanguage = useCallback(
    (preferred?: string | null) => {
      const normalized = normalizeSupportedLanguage(preferred);
      if (!normalized) return;
      setLanguageState(normalized);
      persistLocalLanguage(normalized);
    },
    [persistLocalLanguage]
  );

  const t = useCallback(
    (key: string, vars?: Record<string, string | number>): string => {
      const dict = TRANSLATIONS[language] || TRANSLATIONS.fr;
      let raw = dict[key] ?? TRANSLATIONS.fr[key] ?? TRANSLATIONS.en[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          raw = raw.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v));
        }
      }
      return raw;
    },
    [language]
  );

  // Synchronize HTML lang, document title, and OpenGraph meta tags on language changes
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.lang = language;
    const title = t('meta.title');
    const description = t('meta.description');
    if (title && title !== 'meta.title') {
      document.title = title;
      const ogTitle = document.querySelector('meta[property="og:title"]');
      if (ogTitle) ogTitle.setAttribute('content', title);
    }
    if (description && description !== 'meta.description') {
      const metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) metaDesc.setAttribute('content', description);
      const ogDesc = document.querySelector('meta[property="og:description"]');
      if (ogDesc) ogDesc.setAttribute('content', description);
    }
  }, [language, t]);

  const formatMoney = useCallback(
    (amount: number | string | null | undefined, currency?: string) =>
      formatCurrency(amount, currency, language),
    [language]
  );

  const formatNumber = useCallback(
    (value: number | string | null | undefined) => {
      const numeric = Number(value ?? 0);
      const safe = Number.isFinite(numeric) ? numeric : 0;
      return safe.toLocaleString(locale);
    },
    [locale]
  );

  const formatDate = useCallback(
    (value: string | number | Date | null | undefined, opts?: Intl.DateTimeFormatOptions) => {
      if (!value) return '—';
      const dt = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(dt.getTime())) return String(value);
      return dt.toLocaleDateString(locale, opts);
    },
    [locale]
  );

  const formatDateTime = useCallback(
    (value: string | number | Date | null | undefined, opts?: Intl.DateTimeFormatOptions) => {
      if (!value) return '—';
      const dt = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(dt.getTime())) return String(value);
      return dt.toLocaleString(locale, opts);
    },
    [locale]
  );

  const tStatus = useCallback(
    (status?: string | null) => {
      if (!status) return '—';
      const norm = String(status).trim().toUpperCase();
      const key = `status.${norm}`;
      const translated = t(key);
      if (translated !== key) return translated;
      return formatFallbackCode(norm);
    },
    [t]
  );

  const tTxType = useCallback(
    (txType?: string | null) => {
      if (!txType) return '—';
      const norm = String(txType).trim().toUpperCase();
      const key = `wallet.txType.${norm}`;
      const translated = t(key);
      if (translated !== key) return translated;
      return formatFallbackCode(norm);
    },
    [t]
  );

  const tRole = useCallback(
    (role?: string | null) => {
      if (!role) return '—';
      const norm = String(role).trim().toUpperCase();
      const key = `role.${norm}`;
      const translated = t(key);
      if (translated !== key) return translated;
      return formatFallbackCode(norm);
    },
    [t]
  );

  return (
    <LanguageContext.Provider
      value={{
        language,
        locale,
        setLanguage,
        hydrateUserLanguage,
        t,
        formatMoney,
        formatNumber,
        formatDate,
        formatDateTime,
        tStatus,
        tTxType,
        tRole,
      }}
    >
      {children}
    </LanguageContext.Provider>
  );
};

export function useLanguage(): LanguageContextValue {
  return useContext(LanguageContext);
}
