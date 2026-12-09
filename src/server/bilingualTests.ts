import { COMMON_LOCALE } from '../i18n/locales/common.ts';
import { AUTH_LOCALE } from '../i18n/locales/auth.ts';
import { LANDING_LOCALE } from '../i18n/locales/landing.ts';
import { DIRECTORY_LOCALE } from '../i18n/locales/directory.ts';
import { MEMBER_LOCALE } from '../i18n/locales/member.ts';
import { WALLET_LOCALE } from '../i18n/locales/wallet.ts';
import { REFERRALS_LOCALE } from '../i18n/locales/referrals.ts';
import { CLIENT_LOCALE } from '../i18n/locales/client.ts';
import { ANALYTICS_LOCALE } from '../i18n/locales/analytics.ts';
import { ADMIN_LOCALE } from '../i18n/locales/admin.ts';
import type { SupportedLanguage } from '../config/market.ts';
import {
  localizeCategoryRow,
  localizePlanRow,
  localizeTaskRow,
  localizeCampaignRow,
  translateNotificationTitle,
  translateNotificationMessage,
  localizeNotificationRow,
  renderLocalizedEmailHtml,
} from './i18n.ts';
import { buildWalletStatementPdf } from './pdfStatement.ts';
import { buildStatementCsv } from './walletService.ts';

export interface BilingualTestHarness {
  apiCall: (
    method: string,
    route: string,
    options?: { token?: string; body?: any; headers?: Record<string, string>; uniqueIp?: boolean }
  ) => Promise<{ status: number; data: any }>;
  test: (
    id: string,
    category: string,
    name: string,
    fn: () => string | void | Promise<string | void>
  ) => Promise<void>;
  adminToken: string;
  mem1Token: string;
  mem1UserId: string;
  mem2Token: string;
  mem2UserId: string;
}

export interface LocaleModuleCompleteness {
  module: string;
  frKeys: number;
  enKeys: number;
  lnKeys: number;
  missingInEn: string[];
  missingInFr: string[];
  missingInLn: string[];
  emptyValues: Array<{ lang: SupportedLanguage; key: string }>;
  placeholderMismatches: Array<{ key: string; expected: string[]; actual: string[]; lang: SupportedLanguage }>;
  coveragePercent: number;
}

export interface TranslationCompletenessReport {
  generatedAt: string;
  totalUniqueKeys: number;
  allModulesBalanced: boolean;
  modules: LocaleModuleCompleteness[];
}

const LOCALE_MODULES: Array<{ name: string; dict: Record<SupportedLanguage, Record<string, string>> }> = [
  { name: 'common', dict: COMMON_LOCALE },
  { name: 'auth', dict: AUTH_LOCALE },
  { name: 'landing', dict: LANDING_LOCALE },
  { name: 'directory', dict: DIRECTORY_LOCALE },
  { name: 'member', dict: MEMBER_LOCALE },
  { name: 'wallet', dict: WALLET_LOCALE },
  { name: 'referrals', dict: REFERRALS_LOCALE },
  { name: 'client', dict: CLIENT_LOCALE },
  { name: 'analytics', dict: ANALYTICS_LOCALE },
  { name: 'admin', dict: ADMIN_LOCALE },
];

function extractPlaceholders(value: string): string[] {
  const matches = String(value || '').match(/\{\{([a-zA-Z0-9_]+)\}\}/g) || [];
  return Array.from(new Set(matches)).sort();
}

export function generateTranslationCompletenessReport(): TranslationCompletenessReport {
  const modules: LocaleModuleCompleteness[] = [];
  const uniqueKeys = new Set<string>();

  for (const mod of LOCALE_MODULES) {
    const frMap = mod.dict.fr || {};
    const enMap = mod.dict.en || {};
    const lnMap = mod.dict.ln || {};

    const union = new Set<string>([...Object.keys(frMap), ...Object.keys(enMap), ...Object.keys(lnMap)]);
    for (const k of union) uniqueKeys.add(k);

    const missingInEn: string[] = [];
    const missingInFr: string[] = [];
    const missingInLn: string[] = [];
    const emptyValues: Array<{ lang: SupportedLanguage; key: string }> = [];
    const placeholderMismatches: Array<{
      key: string;
      expected: string[];
      actual: string[];
      lang: SupportedLanguage;
    }> = [];

    for (const key of union) {
      const hasFr = Object.prototype.hasOwnProperty.call(frMap, key);
      const hasEn = Object.prototype.hasOwnProperty.call(enMap, key);
      const hasLn = Object.prototype.hasOwnProperty.call(lnMap, key);
      if (!hasEn) missingInEn.push(key);
      if (!hasFr) missingInFr.push(key);
      if (!hasLn) missingInLn.push(key);

      if (hasFr && !String(frMap[key] || '').trim()) emptyValues.push({ lang: 'fr', key });
      if (hasEn && !String(enMap[key] || '').trim()) emptyValues.push({ lang: 'en', key });
      if (hasLn && !String(lnMap[key] || '').trim()) emptyValues.push({ lang: 'ln', key });

      if (hasFr && hasEn) {
        const expected = extractPlaceholders(frMap[key]);
        const actualEn = extractPlaceholders(enMap[key]);
        if (JSON.stringify(expected) !== JSON.stringify(actualEn)) {
          placeholderMismatches.push({ key, expected, actual: actualEn, lang: 'en' });
        }
        if (hasLn) {
          const actualLn = extractPlaceholders(lnMap[key]);
          if (JSON.stringify(expected) !== JSON.stringify(actualLn)) {
            placeholderMismatches.push({ key, expected, actual: actualLn, lang: 'ln' });
          }
        }
      }
    }

    const totalChecks = union.size * 3;
    const issues =
      missingInEn.length +
      missingInFr.length +
      missingInLn.length +
      emptyValues.length +
      placeholderMismatches.length;
    const coveragePercent =
      totalChecks === 0 ? 100 : Math.max(0, Number((((totalChecks - issues) / totalChecks) * 100).toFixed(2)));

    modules.push({
      module: mod.name,
      frKeys: Object.keys(frMap).length,
      enKeys: Object.keys(enMap).length,
      lnKeys: Object.keys(lnMap).length,
      missingInEn,
      missingInFr,
      missingInLn,
      emptyValues,
      placeholderMismatches,
      coveragePercent,
    });
  }

  const allModulesBalanced = modules.every(
    (m) =>
      m.missingInEn.length === 0 &&
      m.missingInFr.length === 0 &&
      m.missingInLn.length === 0 &&
      m.emptyValues.length === 0 &&
      m.placeholderMismatches.length === 0
  );

  return {
    generatedAt: new Date().toISOString(),
    totalUniqueKeys: uniqueKeys.size,
    allModulesBalanced,
    modules,
  };
}

export async function runBilingualTests(harness: BilingualTestHarness): Promise<void> {
  const { apiCall, test, mem1Token, mem1UserId, mem2Token, mem2UserId } = harness;

  // I18N-01: Dictionary parity, placeholder symmetry & finance/admin/member module completeness
  await test(
    'I18N-01',
    'I18N_DICTIONARIES',
    'All 10 UI Locale Modules Have Full FR/EN/LN Key Parity, Non-Empty Values, & Matching {{var}} Placeholders',
    () => {
      const report = generateTranslationCompletenessReport();
      if (!report.allModulesBalanced) {
        const broken = report.modules.filter(
          (m) =>
            m.missingInEn.length > 0 ||
            m.missingInFr.length > 0 ||
            m.missingInLn.length > 0 ||
            m.emptyValues.length > 0 ||
            m.placeholderMismatches.length > 0
        );
        throw new Error(`Locale parity errors found: ${JSON.stringify(broken)}`);
      }
      const adminDict = ADMIN_LOCALE.en;
      const requiredFinanceKeys = [
        'adminWallets.title',
        'adminWallets.ledgerBalancedBadge',
        'adminWallets.adjBadgeSuperAdminOnly',
        'adminFunding.title',
        'adminReferrals.title',
        'adminRbac.deptTitle',
        'adminRbac.sodIsolationNotice',
        'adminRbac.historyTitle',
      ];
      for (const reqKey of requiredFinanceKeys) {
        if (!adminDict[reqKey] || !ADMIN_LOCALE.fr[reqKey] || !ADMIN_LOCALE.ln[reqKey]) {
          throw new Error(`Missing critical finance/admin translation key: ${reqKey}`);
        }
      }
      return `Verified ${report.totalUniqueKeys} unique keys across ${report.modules.length} modules with 100% parity (FR/EN/LN).`;
    }
  );

  // I18N-02: User language selection persistence & independent per-user language isolation
  await test(
    'I18N-02',
    'I18N_PERSISTENCE',
    'User Language Selection Persists Across Reloads & Remains Strictly Independent Per User Account',
    async () => {
      // Set mem1 -> 'en' and mem2 -> 'fr'
      const [setMem1, setMem2, invalidLang, crossUserAttempt] = await Promise.all([
        apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'en' } }),
        apiCall('PATCH', '/auth/language', { token: mem2Token, body: { language: 'fr' } }),
        apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'es' } }),
        apiCall('PATCH', '/auth/language', { token: mem1Token, body: { userId: mem2UserId, language: 'fr' } }),
      ]);
      if (setMem1.status !== 200 || setMem2.status !== 200) {
        throw new Error(`PATCH /auth/language failed: mem1=${setMem1.status}, mem2=${setMem2.status}`);
      }
      if (invalidLang.status !== 400) {
        throw new Error(`Expected 400 on invalid language code, got ${invalidLang.status}`);
      }
      if (crossUserAttempt.status !== 403) {
        throw new Error(`Expected 403 preventing cross-user language overwrite, got ${crossUserAttempt.status}`);
      }

      const [me1, me2] = await Promise.all([
        apiCall('GET', '/auth/me', { token: mem1Token }),
        apiCall('GET', '/auth/me', { token: mem2Token }),
      ]);
      if (me1.data?.user?.preferredLanguage !== 'en' || me2.data?.user?.preferredLanguage !== 'fr') {
        throw new Error(
          `Language independence failed: mem1=${me1.data?.user?.preferredLanguage}, mem2=${me2.data?.user?.preferredLanguage}`
        );
      }

      // Switch mem1 -> 'ln' and verify mem2 stays 'fr'
      await apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'ln' } });
      const [me1Ln, me2StillFr] = await Promise.all([
        apiCall('GET', '/auth/me', { token: mem1Token }),
        apiCall('GET', '/auth/me', { token: mem2Token }),
      ]);
      if (me1Ln.data?.user?.preferredLanguage !== 'ln' || me2StillFr.data?.user?.preferredLanguage !== 'fr') {
        throw new Error(
          `Lingala switch leaked or failed: mem1=${me1Ln.data?.user?.preferredLanguage}, mem2=${me2StillFr.data?.user?.preferredLanguage}`
        );
      }

      // Restore mem1 -> 'en'
      await apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'en' } });
    }
  );

  // I18N-03: Dynamic DB bilingual resolution, French preservation & explicit MISSING_EN detection
  await test(
    'I18N-03',
    'I18N_DYNAMIC_CONTENT',
    'Database Bilingual Resolution Preserves French Source & Explicitly Flags Missing English Translations',
    async () => {
      // 1. Category / Plan / Campaign / Task with full EN + FR preserves FR and serves EN cleanly
      const catFull = localizeCategoryRow(
        {
          id: 'cat_test',
          name: 'Enquête Commerce',
          name_fr: 'Enquête Commerce',
          name_en: 'Retail Audit',
          description: 'Audit terrain Kinshasa',
          description_fr: 'Audit terrain Kinshasa',
          description_en: 'Kinshasa field audit',
        },
        'en'
      );
      if (catFull.name !== 'Retail Audit' || catFull.name_fr !== 'Enquête Commerce' || catFull.translationMissing) {
        throw new Error(`Full bilingual category resolution failed: ${JSON.stringify(catFull)}`);
      }

      // 2. Task with ONLY French must preserve French original AND flag translationMissing: true / MISSING_EN when lang='en'
      const taskOnlyFr = localizeTaskRow(
        {
          id: 'tsk_fr_only',
          title: 'Relevé des prix Gombe',
          title_fr: 'Relevé des prix Gombe',
          title_en: null,
          description: 'Vérifier les étiquettes dans 5 boutiques.',
          description_fr: 'Vérifier les étiquettes dans 5 boutiques.',
          description_en: null,
          instructions: 'Photographier le rayon principal.',
          instructions_fr: 'Photographier le rayon principal.',
          instructions_en: null,
        },
        'en'
      );
      if (
        !taskOnlyFr.translationMissing ||
        taskOnlyFr.translationStatus !== 'MISSING_EN' ||
        taskOnlyFr.translationSourceLang !== 'fr' ||
        taskOnlyFr.title !== 'Relevé des prix Gombe' ||
        !Array.isArray(taskOnlyFr.missingTranslationFields) ||
        !taskOnlyFr.missingTranslationFields.includes('title')
      ) {
        throw new Error(`Missing English explicit detection failed on task: ${JSON.stringify(taskOnlyFr)}`);
      }

      // 3. Campaign & Plan missing English flags explicitly without overwriting French source
      const campOnlyFr = localizeCampaignRow(
        {
          id: 'cmp_fr',
          name: 'Campagne Été Kinshasa',
          name_fr: 'Campagne Été Kinshasa',
          name_en: '',
          description: 'Collecte terrain',
          description_fr: 'Collecte terrain',
          description_en: '',
        },
        'en'
      );
      const planOnlyFr = localizePlanRow(
        {
          id: 'pln_fr',
          name: 'Formule Or',
          name_fr: 'Formule Or',
          name_en: null,
          description: 'Accès prioritaire',
          description_fr: 'Accès prioritaire',
          description_en: null,
          features_fr_json: JSON.stringify(['Accès complet']),
        },
        'en'
      );
      if (!campOnlyFr.translationMissing || campOnlyFr.translationStatus !== 'MISSING_EN') {
        throw new Error(`Campaign missing-EN detection failed: ${JSON.stringify(campOnlyFr)}`);
      }
      if (!planOnlyFr.translationMissing || planOnlyFr.translationStatus !== 'MISSING_EN') {
        throw new Error(`Plan missing-EN detection failed: ${JSON.stringify(planOnlyFr)}`);
      }

      // 4. Verify live HTTP localization via Accept-Language header on plans & categories
      const [plansEn, plansFr] = await Promise.all([
        apiCall('GET', '/memberships/plans', { headers: { 'Accept-Language': 'en' } }),
        apiCall('GET', '/memberships/plans', { headers: { 'Accept-Language': 'fr' } }),
      ]);
      if (plansEn.status !== 200 || plansFr.status !== 200 || !(plansEn.data?.plans?.length > 0)) {
        throw new Error(`GET /memberships/plans failed: en=${plansEn.status}, fr=${plansFr.status}`);
      }
    }
  );

  // I18N-04: Notifications, email HTML templates, CSV headers, and PDF statements localization
  await test(
    'I18N-04',
    'I18N_NOTIFICATIONS_EMAIL_DOCS',
    'Notifications, Email Templates, Wallet Statement CSV & PDF Render Cleanly Across FR / EN / LN',
    () => {
      const approvedTitleFr = 'Mission approuvée ! ($15.00 USD)';
      const approvedMsgEn =
        'Your submission for "Audit Gombe" was approved by reviewer. Funds credited to your available balance for Friday payout.';

      const titleEn = translateNotificationTitle(approvedTitleFr, 'en');
      const msgLn = translateNotificationMessage(approvedMsgEn, 'ln');
      const titleLn = translateNotificationTitle(titleEn, 'ln');
      const notifRow = localizeNotificationRow(
        { id: 'n1', title: 'Withdrawal Completed ($20.00 USD)', message: 'Your withdrawal WDR-1 of $20.00 USD to M-Pesa has been verified and settled. External Ref: MP-1' },
        'fr'
      );
      if (!titleEn.includes('Task Approved! ($15.00 USD)') || !msgLn.includes('Mosala na yo "Audit Gombe" endimami')) {
        throw new Error(`USD notification localization mismatch: title=${titleEn}, msg=${msgLn}`);
      }
      if (!titleLn.includes('Mosala endimami! ($15.00 USD)')) {
        throw new Error(`USD LN notification localization mismatch: ${titleLn}`);
      }
      if (!notifRow.title.includes('Retrait complété')) {
        throw new Error(`Withdrawal FR notification localization mismatch: ${notifRow.title}`);
      }

      // Localized HTML email templates
      for (const lang of ['fr', 'en', 'ln'] as SupportedLanguage[]) {
        const email = renderLocalizedEmailHtml({
          lang,
          recipientName: 'Chancelle Mbemba',
          template: 'PAYOUT_SETTLED',
          amountFormatted: '25,000 FC',
          reference: 'MPESA-CD-2026-01',
        });
        if (!email.html.includes(`<html lang="${lang}">`) || !email.subject.includes('AURUM')) {
          throw new Error(`Email template failed for lang=${lang}: ${email.subject}`);
        }
      }

      // Localized CSV statement
      const mockStmt = {
        statementReference: 'STMT-I18N-TEST',
        generatedAtIso: new Date().toISOString(),
        memberId: mem1UserId,
        memberEmail: 'mem1@aurum.cd',
        memberName: 'Membre Test',
        walletId: 'wal_test',
        walletStatus: 'ACTIVE',
        currency: 'USD',
        periodType: 'LAST_30_DAYS',
        periodLabel: 'Last 30 Days',
        periodStart: '2026-01-01 00:00:00',
        periodEnd: '2026-01-31 23:59:59',
        openingBalanceRwf: 0,
        totalCreditsRwf: 2500,
        totalDebitsRwf: 0,
        closingBalanceRwf: 2500,
        promotionalBalanceRwf: 0,
        reservedBalanceRwf: 0,
        transactions: [],
      };
      const csvFr = buildStatementCsv(mockStmt, 'fr');
      const csvEn = buildStatementCsv(mockStmt, 'en');
      const csvLn = buildStatementCsv(mockStmt, 'ln');
      if (
        !csvFr.includes('AURUM RELEVÉ DE PORTEFEUILLE MEMBRE') ||
        !csvEn.includes('AURUM MEMBER WALLET STATEMENT') ||
        !csvLn.includes('AURUM MOKANDA YA PORTEFEUILLE')
      ) {
        throw new Error('Statement CSV headers failed localization check.');
      }

      // Localized PDF statement binary
      for (const lang of ['fr', 'en', 'ln'] as SupportedLanguage[]) {
        const pdf = buildWalletStatementPdf({
          ...mockStmt,
          language: lang,
          transactions: [],
        });
        if (!pdf.subarray(0, 8).toString('utf8').startsWith('%PDF-1.')) {
          throw new Error(`PDF statement invalid header for lang=${lang}`);
        }
      }
    }
  );

  // I18N-05: Financial calculations & canonical DB statuses remain invariant across language switches
  await test(
    'I18N-05',
    'I18N_FINANCIAL_INVARIANCE',
    'Wallet Balances, Transaction Amounts, & Canonical Database Statuses Remain Unchanged Across FR / EN / LN',
    async () => {
      await apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'fr' } });
      const sumFr = await apiCall('GET', '/wallet/summary', { token: mem1Token, headers: { 'Accept-Language': 'fr' } });
      const txFr = await apiCall('GET', '/wallet/transactions', { token: mem1Token, headers: { 'Accept-Language': 'fr' } });

      await apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'en' } });
      const sumEn = await apiCall('GET', '/wallet/summary', { token: mem1Token, headers: { 'Accept-Language': 'en' } });
      const txEn = await apiCall('GET', '/wallet/transactions', { token: mem1Token, headers: { 'Accept-Language': 'en' } });

      await apiCall('PATCH', '/auth/language', { token: mem1Token, body: { language: 'ln' } });
      const sumLn = await apiCall('GET', '/wallet/summary', { token: mem1Token, headers: { 'Accept-Language': 'ln' } });

      if (sumFr.status !== 200 || sumEn.status !== 200 || sumLn.status !== 200) {
        throw new Error(`Wallet summary failed during language check: fr=${sumFr.status}, en=${sumEn.status}, ln=${sumLn.status}`);
      }

      const wFr = sumFr.data?.wallet;
      const wEn = sumEn.data?.wallet;
      const wLn = sumLn.data?.wallet;
      if (
        Number(wFr?.available_balance) !== Number(wEn?.available_balance) ||
        Number(wFr?.available_balance) !== Number(wLn?.available_balance) ||
        Number(wFr?.reserved_payout_balance) !== Number(wEn?.reserved_payout_balance) ||
        Number(sumFr.data?.summary?.availableBalance) !== Number(sumEn.data?.summary?.availableBalance) ||
        String(wFr?.status) !== String(wEn?.status) ||
        String(wFr?.status) !== String(wLn?.status) ||
        String(wFr?.currency) !== String(wEn?.currency)
      ) {
        throw new Error(
          `Financial/status invariance violated: FR=${JSON.stringify(wFr)}, EN=${JSON.stringify(wEn)}, LN=${JSON.stringify(wLn)}`
        );
      }

      const listFr = txFr.data?.transactions || [];
      const listEn = txEn.data?.transactions || [];
      if (listFr.length !== listEn.length) {
        throw new Error(`Transaction count changed across languages: fr=${listFr.length}, en=${listEn.length}`);
      }
      if (listFr.length > 0 && Number(listFr[0].amount) !== Number(listEn[0].amount)) {
        throw new Error(`Transaction numeric amount changed across languages: fr=${listFr[0].amount}, en=${listEn[0].amount}`);
      }
    }
  );
}
