import React, { useState } from 'react';
import { MembershipPlan, TaskCategory } from '../types.ts';
import {
  TrendingUp,
  FileText,
  Database,
  Tag,
  Smartphone,
  Globe,
  Languages,
  CheckSquare,
  MapPin,
  ShieldCheck,
  Calendar,
  Wallet,
  ArrowRight,
  ChevronDown,
  AlertCircle,
  CheckCircle2,
  Clock,
} from 'lucide-react';
import heroKinshasaImg from '../assets/images/hero_kinshasa_gombe_1795017332625.jpg';
import kinshasaCommerceImg from '../assets/images/task_kinshasa_commerce_1795017334971.jpg';
import kinshasaDigitalImg from '../assets/images/task_kinshasa_digital_1795017335099.jpg';
import kinshasaAvatarImg from '../assets/images/avatar_member_kinshasa_1795017336342.jpg';
import type { AuthModalMode } from './AuthModal.tsx';
import { BusinessDirectorySection } from './BusinessDirectorySection.tsx';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  MARKET_CONFIG,
  PAYMENT_COMPATIBILITY_AUDIT,
  PaymentChannelAuditItem,
} from '../config/market.ts';

interface PublicLandingProps {
  plans: MembershipPlan[];
  categories: TaskCategory[];
  paymentCompatibility?: PaymentChannelAuditItem[];
  pesapalEnabled?: boolean;
  onOpenAuth: (mode: AuthModalMode) => void;
  onOpenLegal: (topic: string) => void;
  onSelectPlan: (planId: string) => void;
}

export const PublicLanding: React.FC<PublicLandingProps> = ({
  plans,
  categories,
  paymentCompatibility,
  pesapalEnabled = false,
  onOpenAuth,
  onOpenLegal,
  onSelectPlan,
}) => {
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const { t, language, formatMoney } = useLanguage();
  const visiblePaymentChannels = (paymentCompatibility || PAYMENT_COMPATIBILITY_AUDIT).filter(
    (ch) => ch.status !== 'HISTORICAL_READ_ONLY'
  );

  const getCategoryIcon = (code: string) => {
    switch (code) {
      case 'MARKET_RESEARCH':
        return <TrendingUp className="w-4 h-4 text-amber-400" />;
      case 'CONSUMER_SURVEYS':
        return <FileText className="w-4 h-4 text-amber-400" />;
      case 'DATA_ENTRY':
        return <Database className="w-4 h-4 text-amber-400" />;
      case 'DATA_CLASSIFICATION':
        return <Tag className="w-4 h-4 text-amber-400" />;
      case 'APP_TESTING':
        return <Smartphone className="w-4 h-4 text-amber-400" />;
      case 'WEBSITE_TESTING':
        return <Globe className="w-4 h-4 text-amber-400" />;
      case 'TRANSLATION':
        return <Languages className="w-4 h-4 text-amber-400" />;
      case 'CONTENT_QA':
        return <CheckSquare className="w-4 h-4 text-amber-400" />;
      case 'FIELD_RESEARCH':
        return <MapPin className="w-4 h-4 text-amber-400" />;
      case 'INFO_VERIFICATION':
        return <ShieldCheck className="w-4 h-4 text-amber-400" />;
      default:
        return <CheckSquare className="w-4 h-4 text-amber-400" />;
    }
  };

  const faqs = [
    { q: t('landing.faq1.q'), a: t(pesapalEnabled ? 'landing.faq1.a' : 'landing.faq1.aWalletOnly') },
    { q: t('landing.faq2.q'), a: t(pesapalEnabled ? 'landing.faq2.a' : 'landing.faq2.aWalletOnly') },
    { q: t('landing.faq3.q'), a: t('landing.faq3.a') },
    { q: t('landing.faq4.q'), a: t('landing.faq4.a') },
  ];

  return (
    <div className="space-y-24 pb-20">
      {/* 1. HERO SECTION */}
      <section className="relative pt-12 lg:pt-20 px-6 lg:px-12">
        <div className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
          <div className="lg:col-span-7 space-y-6">
            <div className="text-xs text-amber-400/90 font-medium tracking-wide uppercase">
              {t('landing.eyebrow')}
            </div>

            <h1 className="text-4xl sm:text-5xl lg:text-6xl font-extrabold text-white font-display tracking-tight leading-[1.08] text-balance">
              {t('landing.heroTitle')}
            </h1>

            <p className="text-base sm:text-lg text-slate-300 leading-relaxed max-w-2xl">
              {t('landing.heroSubtitle')}
            </p>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-4 pt-2">
              <button
                onClick={() => onOpenAuth('REGISTER')}
                className="px-6 py-3.5 text-sm font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-lg flex items-center justify-center gap-2"
              >
                <span>{t('landing.ctaStart')}</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              <button
                onClick={() => {
                  const el = document.getElementById('categories-showcase');
                  if (el) el.scrollIntoView({ behavior: 'smooth' });
                }}
                className="px-6 py-3.5 text-sm font-semibold text-slate-200 bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 rounded-xl transition-all flex items-center justify-center"
              >
                {t('landing.ctaExplore')}
              </button>
            </div>

            {/* Zero-Pill Metadata Adjacency */}
            <div className="pt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
              <span className="text-slate-200 font-medium">Kinshasa (+243)</span>
              <span aria-hidden="true">·</span>
              <span className="text-slate-200 font-medium">USD ($)</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-amber-300">
                {t('wallet.minimumWithdraw')}: {formatMoney(MARKET_CONFIG.minimumPayoutUsdCents, 'USD')}
              </span>
            </div>
          </div>

          {/* Hero Visual Asset */}
          <div className="lg:col-span-5 relative">
            <div className="relative rounded-2xl overflow-hidden border border-slate-700/80 shadow-2xl bg-slate-900 aspect-video lg:aspect-[4/3]">
              <img
                src={heroKinshasaImg}
                alt="Boulevard du 30 Juin, Gombe, Kinshasa"
                className="w-full h-full object-cover"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#0c121e]/90 via-transparent to-transparent" />

              <div className="absolute bottom-4 left-4 right-4 p-4 rounded-xl bg-[#101827]/90 backdrop-blur-md border border-slate-700/80">
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span className="text-slate-200 font-semibold">{t('landing.heroBadgeCity')}</span>
                  <span className="font-mono text-amber-400 font-bold">USD ($)</span>
                </div>
                <div className="text-xs text-slate-400 leading-snug">{t('landing.heroBadgeDesc')}</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. KPI STRIP */}
      <section className="px-6 lg:px-12">
        <div className="max-w-7xl mx-auto grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-5 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-2xl font-extrabold text-amber-400 font-mono">{t('landing.stat1Value')}</div>
            <div className="text-xs text-slate-400 mt-1">{t('landing.stat1Label')}</div>
          </div>
          <div className="p-5 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-2xl font-extrabold text-white font-mono">{t('landing.stat2Value')}</div>
            <div className="text-xs text-slate-400 mt-1">{t('landing.stat2Label')}</div>
          </div>
          <div className="p-5 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-2xl font-extrabold text-white font-display">{t('landing.stat3Value')}</div>
            <div className="text-xs text-slate-400 mt-1">{t('landing.stat3Label')}</div>
          </div>
          <div className="p-5 rounded-xl bg-[#101827] border border-slate-800">
            <div className="text-2xl font-extrabold text-emerald-400 font-display">{t('landing.stat4Value')}</div>
            <div className="text-xs text-slate-400 mt-1">{t('landing.stat4Label')}</div>
          </div>
        </div>
      </section>

      {/* 3. WORKFLOW LIFECYCLE */}
      <section id="how-it-works" className="px-6 lg:px-12 scroll-mt-20">
        <div className="max-w-7xl mx-auto space-y-10">
          <div className="text-center space-y-3 max-w-2xl mx-auto">
            <h2 className="text-3xl sm:text-4xl font-extrabold text-white font-display">
              {t('landing.workflowTitle')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-400">{t('landing.workflowSubtitle')}</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-5">
            <div className="p-5 rounded-xl bg-[#101827] border border-slate-800 space-y-2.5">
              <ShieldCheck className="w-5 h-5 text-amber-400" />
              <h3 className="text-sm font-bold text-white font-display">{t('landing.step1Title')}</h3>
              <p className="text-xs text-slate-400 leading-relaxed">{t('landing.step1Desc')}</p>
            </div>
            <div className="p-5 rounded-xl bg-[#101827] border border-slate-800 space-y-2.5">
              <FileText className="w-5 h-5 text-amber-400" />
              <h3 className="text-sm font-bold text-white font-display">{t('landing.step2Title')}</h3>
              <p className="text-xs text-slate-400 leading-relaxed">{t('landing.step2Desc')}</p>
            </div>
            <div className="p-5 rounded-xl bg-[#101827] border border-slate-800 space-y-2.5">
              <Calendar className="w-5 h-5 text-amber-400" />
              <h3 className="text-sm font-bold text-white font-display">{t('landing.step3Title')}</h3>
              <p className="text-xs text-slate-400 leading-relaxed">{t('landing.step3Desc')}</p>
            </div>
            <div className="p-5 rounded-xl bg-[#101827] border border-slate-800 space-y-2.5">
              <Wallet className="w-5 h-5 text-amber-400" />
              <h3 className="text-sm font-bold text-white font-display">{t('landing.step4Title')}</h3>
              <p className="text-xs text-slate-400 leading-relaxed">{t('landing.step4Desc')}</p>
            </div>
          </div>
        </div>
      </section>

      {/* 4. 10 TASK CATEGORIES SHOWCASE (ALL POPULATED FOR KINSHASA) */}
      <section id="categories-showcase" className="px-6 lg:px-12 scroll-mt-20">
        <div className="max-w-7xl mx-auto space-y-10">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
            <div className="space-y-2">
              <div className="text-xs text-amber-400 font-semibold tracking-wider uppercase">
                Kinshasa · RDC
              </div>
              <h2 className="text-3xl font-extrabold text-white font-display">
                {t('landing.categoriesTitle')}
              </h2>
              <p className="text-xs sm:text-sm text-slate-400 max-w-2xl">
                {t('landing.categoriesSubtitle')}
              </p>
            </div>
            <button
              onClick={() => onOpenAuth('REGISTER')}
              className="text-xs font-semibold text-amber-400 hover:text-amber-300 flex items-center gap-1.5 transition-colors shrink-0"
            >
              <span>{t('landing.ctaStart')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            {categories.map((cat) => {
              const totalCount = Number(cat.total_count ?? 0);
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => onOpenAuth('LOGIN')}
                  className="text-left p-4 rounded-xl bg-[#101827] border border-slate-800/80 hover:border-amber-500/40 transition-all space-y-2.5 group"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-8 h-8 rounded-lg bg-slate-800 flex items-center justify-center">
                      {getCategoryIcon(cat.code)}
                    </div>
                    <span className="text-[11px] font-mono text-amber-300">
                      {t('landing.previewTasksCount', { count: totalCount })}
                    </span>
                  </div>
                  <h4 className="text-xs font-bold text-white font-display group-hover:text-amber-300 transition-colors">
                    {cat.name}
                  </h4>
                  {language === 'en' && cat.translationMissing && (
                    <span
                      title={t('common.translationMissingEn')}
                      className="inline-block px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-200 font-semibold"
                    >
                      {t('common.translationUnavailableBadge')}
                    </span>
                  )}
                  <p className="text-[11px] text-slate-400 leading-relaxed line-clamp-3">
                    {cat.description}
                  </p>
                </button>
              );
            })}
          </div>

          {/* Visual Showcase Strip (Kinshasa Field + Digital QA) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-4">
            <div className="rounded-xl overflow-hidden border border-slate-800 bg-[#101827] flex flex-col sm:flex-row">
              <div className="sm:w-1/2 aspect-video sm:aspect-auto">
                <img
                  src={kinshasaCommerceImg}
                  alt={t('landing.showcaseFieldTitle')}
                  className="w-full h-full object-cover"
                />
              </div>
              <div className="p-5 sm:w-1/2 flex flex-col justify-between space-y-3">
                <div>
                  <div className="text-[11px] text-amber-400 font-semibold mb-1">
                    {t('landing.showcaseFieldTag')}
                  </div>
                  <h4 className="text-sm font-bold text-white">{t('landing.showcaseFieldTitle')}</h4>
                  <p className="text-xs text-slate-400 leading-relaxed mt-1">
                    {t('landing.showcaseFieldDesc')}
                  </p>
                </div>
                <div className="text-xs font-mono text-amber-300">
                  {t('landing.showcaseFieldRange')}
                </div>
              </div>
            </div>

            <div className="rounded-xl overflow-hidden border border-slate-800 bg-[#101827] flex flex-col sm:flex-row">
              <div className="sm:w-1/2 aspect-video sm:aspect-auto">
                <img
                  src={kinshasaDigitalImg}
                  alt={t('landing.showcaseDigitalTitle')}
                  className="w-full h-full object-cover"
                />
              </div>
              <div className="p-5 sm:w-1/2 flex flex-col justify-between space-y-3">
                <div>
                  <div className="text-[11px] text-amber-400 font-semibold mb-1">
                    {t('landing.showcaseDigitalTag')}
                  </div>
                  <h4 className="text-sm font-bold text-white">{t('landing.showcaseDigitalTitle')}</h4>
                  <p className="text-xs text-slate-400 leading-relaxed mt-1">
                    {t('landing.showcaseDigitalDesc')}
                  </p>
                </div>
                <div className="text-xs font-mono text-amber-300">
                  {t('landing.showcaseDigitalRange')}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4B. KINSHASA BUSINESS DIRECTORY & PROSPECTIVE CLIENTS */}
      <BusinessDirectorySection />

      {/* 5. MEMBERSHIP PLANS + TRUTHFUL DRC PAYMENT COMPATIBILITY MATRIX */}
      <section id="membership-plans" className="px-6 lg:px-12 scroll-mt-20">
        <div className="max-w-7xl mx-auto space-y-12">
          <div className="text-center space-y-3 max-w-2xl mx-auto">
            <h2 className="text-3xl sm:text-4xl font-extrabold text-white font-display">
              {t('landing.pricingTitle')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-400">{t('landing.pricingSubtitle')}</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            {plans.map((p) => {
              const isPopular = p.code === 'PROFESSIONAL';
              return (
                <div
                  key={p.id}
                  className={`relative rounded-2xl p-6 flex flex-col justify-between transition-all ${
                    isPopular
                      ? 'bg-gradient-to-b from-[#131d30] to-[#0f1725] border-2 border-amber-500/60 shadow-xl'
                      : 'bg-[#101827] border border-slate-800'
                  }`}
                >
                  <div className="space-y-4">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xl font-bold text-white font-display">{p.name}</h3>
                        <div className="flex items-center gap-1.5">
                          {language === 'en' && p.translationMissing && (
                            <span
                              title={t('common.translationMissingEn')}
                              className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-700/60 text-[10px] text-amber-200 font-semibold"
                            >
                              {t('common.translationUnavailableBadge')}
                            </span>
                          )}
                          {isPopular && (
                            <span className="text-[11px] font-bold text-amber-400 uppercase tracking-wider">
                              {t('landing.planPopular')}
                            </span>
                          )}
                        </div>
                      </div>
                      <p className="text-xs text-slate-400 mt-1">{p.description}</p>
                    </div>

                    <div className="pt-2 border-t border-slate-800">
                      <div className="flex items-baseline gap-1 font-mono">
                        <span className="text-3xl font-extrabold text-white tabular-nums">
                          ${(p.price_usd / 100).toFixed(0)}
                        </span>
                        <span className="text-xs text-amber-400 font-semibold">USD</span>
                        <span className="text-xs text-slate-400 ml-1">
                          {t('landing.planPeriodDays', { days: p.billing_period_days })}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-2 pt-2 border-t border-slate-800">
                      <ul className="space-y-2 text-xs text-slate-300">
                        {p.features.map((feat, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="text-amber-400 font-bold shrink-0">✓</span>
                            <span>{feat}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  <div className="pt-6 mt-6 border-t border-slate-800">
                    <button
                      onClick={() => onSelectPlan(p.id)}
                      className={`w-full py-3 rounded-xl text-xs font-bold transition-all ${
                        isPopular
                          ? 'bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] text-amber-950 shadow-md'
                          : 'bg-slate-800 hover:bg-slate-700 text-white'
                      }`}
                    >
                      {t(pesapalEnabled ? 'landing.planActivateCta' : 'landing.planActivateWalletCta')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Truthful DRC Payment Channel Operational Matrix */}
          <div className="rounded-2xl bg-[#101827] border border-slate-800 p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-4">
              <div>
                <h3 className="text-base font-bold text-white font-display">
                  {t('landing.paymentTruthTitle')}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">{t('landing.paymentTruthSubtitle')}</p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {visiblePaymentChannels.map((ch) => (
                <div
                  key={ch.id}
                  className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 flex items-start justify-between gap-3"
                >
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-white">
                      {t(`landing.channel.${ch.id}.label`)}
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug">
                      {ch.id === 'PESAPAL_USD_CARD' && ch.status === 'TEMPORARILY_UNAVAILABLE'
                        ? t('landing.channel.PESAPAL_USD_CARD.notesUnavailable')
                        : t(`landing.channel.${ch.id}.notes`)}
                    </p>
                  </div>
                  <div className="shrink-0 flex items-center gap-1.5 text-[11px] font-semibold">
                    {(ch.status === 'OPERATIONAL' || ch.status === 'VERIFIED_LIVE') && (
                      <span className="text-emerald-400 flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{t('landing.paymentOperational')}</span>
                      </span>
                    )}
                    {ch.status === 'TEMPORARILY_UNAVAILABLE' && (
                      <span className="text-slate-300 flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                        <span>{t('landing.paymentTemporarilyUnavailable')}</span>
                      </span>
                    )}
                    {ch.status === 'PENDING_LIVE_USD_VERIFICATION' && (
                      <span className="text-amber-300 flex items-center gap-1">
                        <AlertCircle className="w-3.5 h-3.5" />
                        <span>{t('landing.paymentPendingLiveUsd')}</span>
                      </span>
                    )}
                    {ch.status === 'PENDING_GATEWAY_APPROVAL' && (
                      <span className="text-amber-300 flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        <span>{t('landing.paymentPending')}</span>
                      </span>
                    )}
                    {ch.status === 'MANUAL_TREASURY_ONLY' && (
                      <span className="text-slate-300 flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5" />
                        <span>{t('landing.paymentManualTreasury')}</span>
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 6. KINSHASA ANALYST SPOTLIGHT */}
      <section className="px-6 lg:px-12">
        <div className="max-w-4xl mx-auto rounded-2xl bg-[#101827] border border-slate-800 p-8 flex flex-col md:flex-row items-center gap-8">
          <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-full overflow-hidden shrink-0 border-2 border-amber-500/40 shadow-lg">
            <img
              src={kinshasaAvatarImg}
              alt={t('landing.testimonialAuthor')}
              className="w-full h-full object-cover"
            />
          </div>
          <div className="space-y-2 text-center md:text-left">
            <div className="text-xs text-amber-400 font-semibold uppercase tracking-wider">
              {t('landing.testimonialRole')}
            </div>
            <p className="text-sm sm:text-base text-slate-200 italic leading-relaxed">
              {t('landing.testimonialQuote')}
            </p>
            <div className="text-xs text-slate-400 pt-1">
              <strong className="text-white">{t('landing.testimonialAuthor')}</strong> · Gombe / Limete
            </div>
          </div>
        </div>
      </section>

      {/* 7. FAQ */}
      <section className="px-6 lg:px-12">
        <div className="max-w-3xl mx-auto space-y-6">
          <div className="text-center space-y-2">
            <h2 className="text-3xl font-extrabold text-white font-display">
              {t('landing.faqTitle')}
            </h2>
          </div>

          <div className="space-y-3">
            {faqs.map((faq, idx) => {
              const isOpen = openFaq === idx;
              return (
                <div
                  key={idx}
                  className="rounded-xl border border-slate-800 bg-[#101827] overflow-hidden transition-colors"
                >
                  <button
                    onClick={() => setOpenFaq(isOpen ? null : idx)}
                    className="w-full p-4 text-left flex items-center justify-between gap-4"
                  >
                    <span className="text-xs font-semibold text-white">{faq.q}</span>
                    <ChevronDown
                      className={`w-4 h-4 text-slate-400 transition-transform ${
                        isOpen ? 'rotate-180 text-amber-400' : ''
                      }`}
                    />
                  </button>
                  {isOpen && (
                    <div className="px-4 pb-4 text-xs text-slate-300 leading-relaxed border-t border-slate-800/60 pt-3">
                      {faq.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* 8. CALL TO ACTION STRIP */}
      <section className="px-6 lg:px-12">
        <div className="max-w-7xl mx-auto rounded-2xl bg-gradient-to-r from-[#111a2c] via-[#162238] to-[#111a2c] border border-amber-500/30 p-8 sm:p-12 text-center space-y-6">
          <h2 className="text-3xl sm:text-4xl font-extrabold text-white font-display text-balance">
            {t('landing.bottomCtaTitle')}
          </h2>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 pt-2">
            <button
              onClick={() => onOpenAuth('REGISTER')}
              className="px-8 py-3.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-lg"
            >
              {t('landing.ctaStart')}
            </button>
            <button
              onClick={() => onOpenAuth('CLIENT_REGISTER')}
              className="px-6 py-3.5 text-xs font-semibold text-amber-300 hover:text-amber-200 bg-amber-950/30 hover:bg-amber-950/50 border border-amber-500/40 rounded-xl transition-all"
            >
              {t('landing.ctaClient')}
            </button>
            <button
              onClick={() => onOpenLegal('REGULATORY')}
              className="px-6 py-3.5 text-xs font-semibold text-slate-300 hover:text-white bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 rounded-xl transition-all"
            >
              {t('footer.compliance')}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
