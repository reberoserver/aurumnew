import React from 'react';
import { User } from '../types.ts';
import {
  ShieldCheck,
  LogOut,
  LayoutDashboard,
  Building2,
  Globe,
  Menu,
  X,
} from 'lucide-react';
import type { AuthModalMode } from './AuthModal.tsx';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import type { SupportedLanguage } from '../config/market.ts';

export type AppView = 'LANDING' | 'MEMBER_DASHBOARD' | 'ADMIN_DASHBOARD' | 'CLIENT_DASHBOARD';

interface NavbarProps {
  user: User | null;
  currentView: AppView;
  onNavigate: (view: AppView) => void;
  onOpenAuth: (mode: AuthModalMode) => void;
  onLogout: () => void;
  onOpenLegal: (topic: string) => void;
}

const LANG_OPTIONS: Array<{ code: SupportedLanguage; label: string }> = [
  { code: 'fr', label: 'FR' },
  { code: 'ln', label: 'LN' },
  { code: 'en', label: 'EN' },
];

export const Navbar: React.FC<NavbarProps> = ({
  user,
  currentView,
  onNavigate,
  onOpenAuth,
  onLogout,
  onOpenLegal,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const { language, setLanguage, t } = useLanguage();

  const isAdminOrReviewer = Boolean(user?.canAccessAdmin);
  const isClient = Boolean(user?.roles.includes('ROLE_CLIENT') && !isAdminOrReviewer);

  return (
    <header className="sticky top-0 z-50 bg-[#0c121e]/95 backdrop-blur-md border-b border-slate-800/80 px-3 sm:px-6 lg:px-12 py-3 sm:py-3.5 transition-colors">
      <div className="max-w-7xl mx-auto flex items-center justify-between gap-2 sm:gap-6">
        {/* ZONE 1: Brand Wordmark */}
        <button
          onClick={() => onNavigate('LANDING')}
          className="text-left group flex items-center gap-2 sm:gap-3 cursor-pointer select-none shrink-0"
        >
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#e7c985] to-[#b89345] flex items-center justify-center font-bold text-[#0c121e] text-base shadow-sm group-hover:scale-105 transition-transform">
            A
          </div>
          <div className="flex flex-col">
            <span className="text-lg sm:text-xl font-bold tracking-tight text-white font-display leading-none whitespace-nowrap">
              AURUM
            </span>
            <span className="hidden sm:block text-[10px] font-medium text-amber-400/90 tracking-wide whitespace-nowrap mt-0.5">
              {t('nav.marketBadge')}
            </span>
          </div>
        </button>

        {/* ZONE 2: Navigation Links */}
        <nav className="hidden lg:flex items-center gap-6 text-sm font-medium text-slate-300">
          <button
            onClick={() => onNavigate('LANDING')}
            className={`transition-colors whitespace-nowrap shrink-0 ${
              currentView === 'LANDING' ? 'text-amber-400 font-semibold' : 'hover:text-white'
            }`}
          >
            {t('nav.overview')}
          </button>

          {!isClient && (
            <button
              onClick={() => {
                if (user) onNavigate('MEMBER_DASHBOARD');
                else onOpenAuth('LOGIN');
              }}
              className={`transition-colors whitespace-nowrap shrink-0 ${
                currentView === 'MEMBER_DASHBOARD' ? 'text-amber-400 font-semibold' : 'hover:text-white'
              }`}
            >
              {t('nav.marketplace')}
            </button>
          )}

          <button
            onClick={() => {
              if (isClient) onNavigate('CLIENT_DASHBOARD');
              else onOpenAuth('CLIENT_LOGIN');
            }}
            className={`transition-colors whitespace-nowrap shrink-0 ${
              currentView === 'CLIENT_DASHBOARD' ? 'text-amber-400 font-semibold' : 'hover:text-white'
            }`}
          >
            {t('nav.clientConsole')}
          </button>

          <button
            onClick={() => {
              const el = document.getElementById('kinshasa-directory');
              if (el) {
                el.scrollIntoView({ behavior: 'smooth' });
              } else {
                onNavigate('LANDING');
                setTimeout(() => {
                  document.getElementById('kinshasa-directory')?.scrollIntoView({ behavior: 'smooth' });
                }, 120);
              }
            }}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            {t('nav.directory')}
          </button>

          <button
            onClick={() => {
              const el = document.getElementById('membership-plans');
              if (el) el.scrollIntoView({ behavior: 'smooth' });
              else onNavigate('LANDING');
            }}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            {t('nav.pricing')}
          </button>

          <button
            onClick={() => onOpenLegal('TERMS')}
            className="hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            {t('footer.compliance')}
          </button>
        </nav>

        {/* ZONE 3: Primary Action Area + Compact Language Switcher */}
        <div className="flex items-center gap-3 shrink-0">
          {/* Language Switcher (FR default | LN | EN) */}
          <div
            className="flex items-center rounded-lg border border-slate-700/80 bg-slate-900/90 p-0.5 text-[11px] font-semibold"
            role="group"
            aria-label="Language switcher"
          >
            <Globe className="w-3.5 h-3.5 text-slate-400 ml-1.5 mr-1 hidden sm:block" />
            {LANG_OPTIONS.map((opt) => {
              const active = language === opt.code;
              return (
                <button
                  key={opt.code}
                  type="button"
                  onClick={() => setLanguage(opt.code)}
                  className={`px-2 py-1 rounded-md transition-colors ${
                    active
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {user ? (
            <div className="flex items-center gap-2.5">
              {isAdminOrReviewer ? (
                <button
                  onClick={() =>
                    onNavigate(currentView === 'ADMIN_DASHBOARD' ? 'MEMBER_DASHBOARD' : 'ADMIN_DASHBOARD')
                  }
                  className="px-3.5 py-1.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-lg transition-all shadow-sm flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    {currentView === 'ADMIN_DASHBOARD' ? t('nav.memberConsole') : t('nav.adminConsole')}
                  </span>
                </button>
              ) : isClient ? (
                <button
                  onClick={() =>
                    onNavigate(currentView === 'CLIENT_DASHBOARD' ? 'LANDING' : 'CLIENT_DASHBOARD')
                  }
                  className="px-3.5 py-1.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-lg transition-all shadow-sm flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <Building2 className="w-3.5 h-3.5" />
                  <span>
                    {currentView === 'CLIENT_DASHBOARD' ? t('nav.overview') : t('nav.clientConsole')}
                  </span>
                </button>
              ) : (
                <button
                  onClick={() =>
                    onNavigate(currentView === 'MEMBER_DASHBOARD' ? 'LANDING' : 'MEMBER_DASHBOARD')
                  }
                  className="px-3.5 py-1.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-lg transition-all shadow-sm flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <LayoutDashboard className="w-3.5 h-3.5" />
                  <span>
                    {currentView === 'MEMBER_DASHBOARD' ? t('nav.overview') : t('nav.memberConsole')}
                  </span>
                </button>
              )}

              <button
                onClick={onLogout}
                className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800/80 rounded-md transition-colors"
                title={t('nav.signOut')}
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 sm:gap-3">
              <button
                onClick={() => onOpenAuth('LOGIN')}
                className="text-xs font-medium text-slate-300 hover:text-white transition-colors whitespace-nowrap shrink-0 px-1.5"
              >
                {t('nav.login')}
              </button>
              <button
                onClick={() => onOpenAuth('REGISTER')}
                className="hidden sm:inline-block px-4 py-2 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-lg transition-all shadow-sm whitespace-nowrap shrink-0"
              >
                {t('nav.register')}
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            className="lg:hidden p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-slate-800/80 transition-colors"
            aria-label={t('nav.menu')}
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>
      </div>

      {mobileMenuOpen && (
        <div className="lg:hidden mt-3 pt-3 border-t border-slate-800/80 space-y-2 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                onNavigate('LANDING');
                setMobileMenuOpen(false);
              }}
              className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
            >
              {t('nav.overview')}
            </button>
            {!isClient && (
              <button
                type="button"
                onClick={() => {
                  if (user) onNavigate('MEMBER_DASHBOARD');
                  else onOpenAuth('LOGIN');
                  setMobileMenuOpen(false);
                }}
                className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
              >
                {t('nav.marketplace')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (isClient) onNavigate('CLIENT_DASHBOARD');
                else onOpenAuth('CLIENT_LOGIN');
                setMobileMenuOpen(false);
              }}
              className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
            >
              {t('nav.clientConsole')}
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileMenuOpen(false);
                onNavigate('LANDING');
                setTimeout(() => {
                  document.getElementById('kinshasa-directory')?.scrollIntoView({ behavior: 'smooth' });
                }, 120);
              }}
              className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
            >
              {t('nav.directory')}
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileMenuOpen(false);
                onNavigate('LANDING');
                setTimeout(() => {
                  document.getElementById('membership-plans')?.scrollIntoView({ behavior: 'smooth' });
                }, 120);
              }}
              className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
            >
              {t('nav.pricing')}
            </button>
            <button
              type="button"
              onClick={() => {
                onOpenLegal('TERMS');
                setMobileMenuOpen(false);
              }}
              className="px-3 py-2 rounded-lg bg-slate-900 text-left text-slate-200 hover:text-amber-300"
            >
              {t('footer.compliance')}
            </button>
            {!user && (
              <button
                type="button"
                onClick={() => {
                  onOpenAuth('REGISTER');
                  setMobileMenuOpen(false);
                }}
                className="col-span-2 px-3 py-2 rounded-lg text-center font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a]"
              >
                {t('nav.register')}
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
};
