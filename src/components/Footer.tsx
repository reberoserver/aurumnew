import React from 'react';
import { Shield, FileText, Lock, RefreshCw } from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { MARKET_CONFIG } from '../config/market.ts';

interface FooterProps {
  onOpenLegal: (topic: string) => void;
}

export const Footer: React.FC<FooterProps> = ({ onOpenLegal }) => {
  const { t, formatMoney } = useLanguage();

  return (
    <footer className="bg-[#090d15] border-t border-slate-800/80 text-slate-400 py-12 px-6 lg:px-12 transition-colors">
      <div className="max-w-7xl mx-auto">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-8 mb-10">
          {/* Column 1: Brand & Tagline */}
          <div className="md:col-span-1 space-y-3">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-md bg-gradient-to-br from-[#e7c985] to-[#b89345] flex items-center justify-center font-bold text-[#0c121e] text-sm">
                A
              </div>
              <span className="text-lg font-bold tracking-tight text-white font-display">
                {MARKET_CONFIG.brandName}
              </span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">{t('footer.tagline')}</p>
            <div className="text-xs text-amber-400/90 font-medium pt-1">
              {t('footer.launchLine')}
            </div>
          </div>

          {/* Column 2: Platform Architecture */}
          <div>
            <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider mb-3">
              {t('footer.workflowTitle')}
            </h4>
            <ul className="space-y-2 text-xs">
              <li className="text-slate-400">{t('footer.workflowMonWed')}</li>
              <li className="text-slate-400">{t('footer.workflowThu')}</li>
              <li className="text-slate-400">{t('footer.workflowFri')}</li>
              <li className="text-slate-400">{t('footer.workflowLedger')}</li>
            </ul>
          </div>

          {/* Column 3: Legal & Regulatory Policies */}
          <div>
            <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider mb-3">
              {t('footer.compliance')}
            </h4>
            <ul className="space-y-2 text-xs">
              <li>
                <button
                  onClick={() => onOpenLegal('TERMS')}
                  className="hover:text-amber-400 transition-colors flex items-center gap-1.5"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{t('footer.terms')}</span>
                </button>
              </li>
              <li>
                <button
                  onClick={() => onOpenLegal('PRIVACY')}
                  className="hover:text-amber-400 transition-colors flex items-center gap-1.5"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>{t('footer.privacy')}</span>
                </button>
              </li>
              <li>
                <button
                  onClick={() => onOpenLegal('REFUND')}
                  className="hover:text-amber-400 transition-colors flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{t('footer.refund')}</span>
                </button>
              </li>
              <li>
                <button
                  onClick={() => onOpenLegal('REGULATORY')}
                  className="hover:text-amber-400 transition-colors flex items-center gap-1.5"
                >
                  <Shield className="w-3.5 h-3.5" />
                  <span>{t('footer.antiPyramid')}</span>
                </button>
              </li>
            </ul>
          </div>

          {/* Column 4: Contact & Compliance */}
          <div>
            <h4 className="text-xs font-semibold text-slate-200 uppercase tracking-wider mb-3">
              {t('footer.deskTitle')}
            </h4>
            <p className="text-xs text-slate-400 leading-relaxed mb-2">
              {t('footer.deskAddress')}
            </p>
            <div className="text-xs text-slate-300">
              {t('footer.supportLabel')}{' '}
              <span className="text-amber-300/90 font-mono">{MARKET_CONFIG.supportEmail}</span>
            </div>
            <div className="text-xs text-slate-300 mt-1">
              {t('footer.complianceLabel')}{' '}
              <span className="text-amber-300/90 font-mono">{MARKET_CONFIG.complianceEmail}</span>
            </div>
          </div>
        </div>

        {/* Operational Safeguard Banner */}
        <div className="p-4 rounded-lg bg-slate-900/60 border border-slate-800 text-xs text-slate-400 leading-relaxed mb-6 space-y-1.5">
          <div>
            <strong className="text-slate-300">{t('footer.disclosureTitle')}</strong>{' '}
            {t('footer.disclosureBody', {
              minPayout: formatMoney(MARKET_CONFIG.minimumPayoutUsdCents, 'USD'),
            })}
          </div>
          <div className="text-[11px] text-amber-300/80">{t('legal.noticeBanner')}</div>
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-400 border-t border-slate-800/60 pt-6">
          <div>{t('footer.copyright')}</div>
          <div className="flex flex-wrap items-center gap-3 text-slate-400">
            <span>Kinshasa · RDC (USD $)</span>
            <span>·</span>
            <span>+243 · Africa/Kinshasa</span>
            <span>·</span>
            <span>FR · LN · EN</span>
          </div>
        </div>
      </div>
    </footer>
  );
};
