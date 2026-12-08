import { SupportedLanguage } from '../config/market.ts';
import { COMMON_LOCALE } from './locales/common.ts';
import { AUTH_LOCALE } from './locales/auth.ts';
import { LANDING_LOCALE } from './locales/landing.ts';
import { DIRECTORY_LOCALE } from './locales/directory.ts';
import { MEMBER_LOCALE } from './locales/member.ts';
import { WALLET_LOCALE } from './locales/wallet.ts';
import { REFERRALS_LOCALE } from './locales/referrals.ts';
import { CLIENT_LOCALE } from './locales/client.ts';
import { ANALYTICS_LOCALE } from './locales/analytics.ts';
import { ADMIN_LOCALE } from './locales/admin.ts';

function buildLocaleDictionary(lang: SupportedLanguage): Record<string, string> {
  return {
    ...COMMON_LOCALE[lang],
    ...AUTH_LOCALE[lang],
    ...LANDING_LOCALE[lang],
    ...DIRECTORY_LOCALE[lang],
    ...MEMBER_LOCALE[lang],
    ...WALLET_LOCALE[lang],
    ...REFERRALS_LOCALE[lang],
    ...CLIENT_LOCALE[lang],
    ...ANALYTICS_LOCALE[lang],
    ...ADMIN_LOCALE[lang],
  };
}

export const TRANSLATIONS: Record<SupportedLanguage, Record<string, string>> = {
  fr: buildLocaleDictionary('fr'),
  ln: buildLocaleDictionary('ln'),
  en: buildLocaleDictionary('en'),
};
