/**
 * AURUM — Centralized Market, USD Operational Currency & Payment Verification Configuration
 *
 * Democratic Republic of the Congo (CD), Launch City: Kinshasa
 * Operational Currency (Sole Active Currency): US Dollar (USD — stored as integer USD cents, $1.00 = 100)
 * Historical Audit-Only Currencies (Preserved Without Conversion/Commingling): CDF, RWF
 * Languages: French ('fr', default), Lingala ('ln'), English ('en')
 */

export type SupportedLanguage = 'fr' | 'ln' | 'en';
export type OperationalCurrencyCode = 'USD';
export type LegacyCurrencyCode = 'CDF' | 'RWF';
export type CurrencyCode = OperationalCurrencyCode | LegacyCurrencyCode;

export type PaymentChannelOperationalStatus =
  | 'OPERATIONAL'
  | 'VERIFIED_LIVE'
  | 'PENDING_LIVE_USD_VERIFICATION'
  | 'PENDING_GATEWAY_APPROVAL'
  | 'TEMPORARILY_UNAVAILABLE'
  | 'MANUAL_TREASURY_ONLY'
  | 'HISTORICAL_READ_ONLY';

export interface PaymentChannelAuditItem {
  id: string;
  label: string;
  currency: string;
  status: PaymentChannelOperationalStatus;
  notes: string;
}

export const MINIMUM_PAYOUT_USD_CENTS = 1000; // $10.00 USD
export const MIN_TASK_REWARD_USD_CENTS = 50; // $0.50 USD
export const MAX_TASK_REWARD_USD_CENTS = 5_000_000; // $50,000.00 USD
export const MAX_TASK_TOTAL_BUDGET_USD_CENTS = 50_000_000; // $500,000.00 USD
export const WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS = 5000; // $50.00 USD
export const DEFAULT_REFERRAL_BONUS_USD_CENTS = 200; // $2.00 USD
export const DEFAULT_REFERRAL_MIN_TASK_REWARD_USD_CENTS = 100; // $1.00 USD

export const MARKET_CONFIG = {
  brandName: 'AURUM',
  countryCode: 'CD',
  countryNameEn: 'Democratic Republic of the Congo',
  countryNameFr: 'République Démocratique du Congo',
  countryNameLn: 'Republiki ya Kongó Demokratiki',
  launchCity: 'Kinshasa',
  callingCode: '+243',
  timezone: 'Africa/Kinshasa',
  primaryCurrency: 'USD' as OperationalCurrencyCode,
  primaryCurrencyName: 'US Dollar',
  primaryCurrencySymbol: '$',
  legacyCurrencies: ['CDF', 'RWF'] as LegacyCurrencyCode[],
  defaultLanguage: 'fr' as SupportedLanguage,
  supportedLanguages: ['fr', 'ln', 'en'] as SupportedLanguage[],
  minimumPayoutUsdCents: MINIMUM_PAYOUT_USD_CENTS,
  payoutDay: 'Friday',
  supportEmail: 'support@aurum.cd',
  complianceEmail: 'compliance@aurum.cd',
  billingEmail: 'billing@aurum.cd',
  kinshasaDistricts: [
    'Gombe',
    'Limete',
    'Ngaliema',
    'Bandalungwa',
    'Kintambo',
    'Matete',
    'Masina',
    'Lingwala',
    'Kasa-Vubu',
    'Lemba',
    'Barumbu',
    'Mont-Ngafula',
  ],
} as const;

export function getPaymentCompatibilityAudit(options?: {
  pesapalEnabled?: boolean;
  pesapalLiveUsdVerified?: boolean;
}): PaymentChannelAuditItem[] {
  const pesapalEnabled = options?.pesapalEnabled === true;
  const pesapalLiveVerified = pesapalEnabled && Boolean(options?.pesapalLiveUsdVerified);
  return [
    {
      id: 'PESAPAL_USD_CARD',
      label: 'Pesapal v3 — Visa / Mastercard (USD)',
      currency: 'USD',
      status: !pesapalEnabled
        ? 'TEMPORARILY_UNAVAILABLE'
        : pesapalLiveVerified
          ? 'VERIFIED_LIVE'
          : 'PENDING_LIVE_USD_VERIFICATION',
      notes: !pesapalEnabled
        ? 'TEMPORARILY UNAVAILABLE: Pesapal card checkout and deposit payments are temporarily disabled. Existing payment history remains preserved.'
        : pesapalLiveVerified
          ? 'Live USD production transactions and settlements verified on Pesapal v3.'
          : 'UNVERIFIED IN LIVE PRODUCTION: Pesapal v3 is configured in USD, but live production USD transactions and settlements have not yet been verified.',
    },
    {
      id: 'MPESA_DRC_USD',
      label: 'Vodacom M-Pesa DRC (USD)',
      currency: 'USD',
      status: 'PENDING_GATEWAY_APPROVAL',
      notes: 'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification are required before activation.',
    },
    {
      id: 'ORANGE_MONEY_DRC_USD',
      label: 'Orange Money DRC (USD)',
      currency: 'USD',
      status: 'PENDING_GATEWAY_APPROVAL',
      notes: 'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification are required before activation.',
    },
    {
      id: 'AIRTEL_MONEY_DRC_USD',
      label: 'Airtel Money DRC (USD)',
      currency: 'USD',
      status: 'PENDING_GATEWAY_APPROVAL',
      notes: 'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification are required before activation.',
    },
    {
      id: 'MANUAL_TREASURY_USD',
      label: 'Manual Audited USD Settlement (Treasury Queue)',
      currency: 'USD',
      status: 'MANUAL_TREASURY_ONLY',
      notes: 'Dual-control manual USD withdrawal settlement queue with mandatory external payment evidence reference.',
    },
    {
      id: 'LEGACY_HISTORICAL_CDF_RWF',
      label: 'Historical CDF & RWF Audit Ledger Records',
      currency: 'CDF / RWF',
      status: 'HISTORICAL_READ_ONLY',
      notes: 'Read-only historical accounting archive preserved without implicit conversion or commingling with operational USD ledgers.',
    },
  ];
}

export const PAYMENT_COMPATIBILITY_AUDIT: PaymentChannelAuditItem[] = getPaymentCompatibilityAudit({
  pesapalLiveUsdVerified: false,
});

export function getLocaleForLanguage(language?: SupportedLanguage): string {
  return language === 'en' ? 'en-US' : 'fr-FR';
}

export function isOperationalCurrency(currency?: string | null): boolean {
  return String(currency || '').trim().toUpperCase() === MARKET_CONFIG.primaryCurrency;
}

export function assertOperationalCurrency(currency?: string | null, context = 'operation'): 'USD' {
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (norm !== 'USD') {
    const err: any = new Error(
      `Unsupported currency '${norm}' for ${context}. USD is the only operational currency on AURUM.`
    );
    err.statusCode = 400;
    err.code = 'USD_ONLY_CURRENCY_REQUIRED';
    throw err;
  }
  return 'USD';
}

/**
 * Formats integer monetary amounts using strict per-currency display rules.
 * - USD amounts are stored as integer cents ($1.00 = 100) and formatted with 2 decimals ($5.00 USD).
 * - Historical CDF and RWF amounts are stored as integer units and formatted strictly read-only without conversion.
 */
export function formatCurrency(
  amount: number | string | null | undefined,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  const numeric = Number(amount ?? 0);
  const safeInt = Number.isFinite(numeric) ? Math.round(numeric) : 0;
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const locale = getLocaleForLanguage(language);

  if (norm === 'USD') {
    const dollars = safeInt / 100;
    const formatted = dollars.toLocaleString(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return dollars < 0 ? `-$${formatted.replace(/^-/, '')} USD` : `$${formatted} USD`;
  }
  if (norm === 'CDF' || norm === 'FC') {
    return `${safeInt.toLocaleString(locale)} FC`;
  }
  return `${safeInt.toLocaleString(locale)} ${norm}`;
}

/**
 * Formats major numeric part for KPI cards where currency unit label is rendered separately.
 */
export function formatCurrencyValueOnly(
  amount: number | string | null | undefined,
  currency: string = MARKET_CONFIG.primaryCurrency,
  language: SupportedLanguage = MARKET_CONFIG.defaultLanguage
): string {
  const numeric = Number(amount ?? 0);
  const safeInt = Number.isFinite(numeric) ? Math.round(numeric) : 0;
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const locale = getLocaleForLanguage(language);
  if (norm === 'USD') {
    const dollars = safeInt / 100;
    const formatted = Math.abs(dollars).toLocaleString(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return dollars < 0 ? `-$${formatted}` : `$${formatted}`;
  }
  return safeInt.toLocaleString(locale);
}

export function centsToDollarsNumber(cents: number | string | null | undefined): number {
  const numeric = Number(cents ?? 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric) / 100;
}

export function dollarsToCents(dollars: number | string | null | undefined): number {
  const numeric = Number(dollars ?? 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.round(numeric * 100);
}

export function getCurrencyUnitLabel(currency: string = MARKET_CONFIG.primaryCurrency): string {
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (norm === 'CDF') return 'FC';
  return norm;
}

/**
 * Resolves country names or ISO codes into standardized ISO-3166 alpha-2 codes
 * so DRC variants never truncate to 'DE' (e.g. 'Democratic Republic...').
 */
export function resolveCountryIso2(country?: string | null): string {
  const raw = String(country || '').trim();
  if (!raw) return MARKET_CONFIG.countryCode;
  const upper = raw.toUpperCase();
  if (
    upper === 'CD' ||
    upper === 'COD' ||
    upper === 'DRC' ||
    upper === 'RDC' ||
    upper.includes('CONGO') ||
    upper.includes('KINSHASA')
  ) {
    return 'CD';
  }
  if (upper === 'RW' || upper === 'RWA' || upper.includes('RWANDA') || upper.includes('KIGALI')) {
    return 'RW';
  }
  if (/^[A-Z]{2}$/.test(upper)) {
    return upper;
  }
  return MARKET_CONFIG.countryCode;
}

/**
 * Returns authoritative minimum USD withdrawal threshold in integer USD cents.
 * Historical non-USD currencies are not eligible for new operational withdrawals.
 */
export function getMinimumWithdrawalForCurrency(
  currency?: string | null,
  overrides?: { usd?: number; usdCents?: number }
): number {
  const norm = String(currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (norm === 'USD') {
    const custom = overrides?.usdCents ?? overrides?.usd;
    return Number.isFinite(custom) && Number(custom) > 0
      ? Math.round(Number(custom))
      : MARKET_CONFIG.minimumPayoutUsdCents;
  }
  return MARKET_CONFIG.minimumPayoutUsdCents;
}

export function getPhonePlaceholder(countryCode: string = MARKET_CONFIG.countryCode): string {
  return resolveCountryIso2(countryCode) === 'RW' ? '+250 788 000 000' : '+243 81 000 0000';
}
