import React, { useState } from 'react';
import { api, setStoredToken } from '../api.ts';
import {
  X,
  Lock,
  Mail,
  Phone,
  User,
  Eye,
  EyeOff,
  AlertCircle,
  CheckCircle2,
  Building2,
  Globe,
  KeyRound,
  ArrowLeft,
} from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { MARKET_CONFIG } from '../config/market.ts';

export type AuthModalMode =
  | 'LOGIN'
  | 'REGISTER'
  | 'FORGOT_PASSWORD'
  | 'RESET_PASSWORD'
  | 'CLIENT_LOGIN'
  | 'CLIENT_REGISTER';

interface AuthModalProps {
  isOpen: boolean;
  initialMode: AuthModalMode;
  initialReferralCode?: string;
  initialResetToken?: string;
  googleAuthEnabled?: boolean;
  onOpenLegal?: (topic: string) => void;
  onClose: () => void;
  onSuccess: () => void;
}

function meetsRegistrationPasswordComplexity(pwd: string): boolean {
  if (pwd.length < 10 || pwd.length > 128) return false;
  if (/password|aurum123|123456|demo/i.test(pwd)) return false;
  return (
    /[a-z]/.test(pwd) &&
    /[A-Z]/.test(pwd) &&
    /[0-9]/.test(pwd) &&
    /[^A-Za-z0-9]/.test(pwd)
  );
}

function meetsStrongPasswordComplexity(pwd: string): boolean {
  if (pwd.length < 12 || pwd.length > 128) return false;
  return (
    /[a-z]/.test(pwd) &&
    /[A-Z]/.test(pwd) &&
    /[0-9]/.test(pwd) &&
    /[^A-Za-z0-9]/.test(pwd)
  );
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  initialMode,
  initialReferralCode = '',
  initialResetToken = '',
  googleAuthEnabled = false,
  onOpenLegal,
  onClose,
  onSuccess,
}) => {
  const { t, language } = useLanguage();

  const [mode, setMode] = useState<AuthModalMode>(initialMode);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const popupWatchRef = React.useRef<number | null>(null);

  // Login form state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);

  // Member Register form state (minimalist: extended details collected after registration)
  const [regFirstName, setRegFirstName] = useState('');
  const [regLastName, setRegLastName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPhone, setRegPhone] = useState('+243');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [showRegConfirmPassword, setShowRegConfirmPassword] = useState(false);
  const [regTermsAccepted, setRegTermsAccepted] = useState(false);
  const [regReferralCode, setRegReferralCode] = useState(initialReferralCode);

  // Forgot & Reset password states
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSubmitted, setForgotSubmitted] = useState(false);
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [showResetConfirmPassword, setShowResetConfirmPassword] = useState(false);
  const [resetDone, setResetDone] = useState(false);

  // External Client Register form state (accessible only via dedicated External Client flow)
  const [cliType, setCliType] = useState<'BUSINESS' | 'INDIVIDUAL'>('BUSINESS');
  const [cliBusinessName, setCliBusinessName] = useState('');
  const [cliContactPerson, setCliContactPerson] = useState('');
  const [cliEmail, setCliEmail] = useState('');
  const [cliPhone, setCliPhone] = useState('+243');
  const [cliCountry, setCliCountry] = useState<string>(MARKET_CONFIG.countryNameEn);
  const [cliDescription, setCliDescription] = useState('');
  const [cliPassword, setCliPassword] = useState('');
  const [showCliPassword, setShowCliPassword] = useState(false);
  const [cliReferralCode, setCliReferralCode] = useState(initialReferralCode);

  React.useEffect(() => {
    setMode(initialMode);
    setError(null);
    setSuccessMsg(null);
    setGoogleLoading(false);
    setForgotSubmitted(false);
    setResetDone(false);
    setLoginPassword('');
    setRegPassword('');
    setRegConfirmPassword('');
    setResetPassword('');
    setResetConfirmPassword('');
    setCliPassword('');
    if (initialReferralCode) {
      setRegReferralCode(initialReferralCode);
      setCliReferralCode(initialReferralCode);
    }
    if (initialResetToken) {
      setResetToken(initialResetToken);
    }
  }, [initialMode, initialReferralCode, initialResetToken, isOpen]);

  React.useEffect(() => {
    const clearPopupWatch = () => {
      if (popupWatchRef.current !== null) {
        window.clearInterval(popupWatchRef.current);
        popupWatchRef.current = null;
      }
    };

    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin || '';
      const allowedOrigin =
        origin === window.location.origin ||
        origin.endsWith('.run.app') ||
        origin.includes('localhost');
      if (!allowedOrigin) return;

      if (event.data?.type === 'AURUM_GOOGLE_AUTH_SUCCESS' && typeof event.data?.token === 'string') {
        clearPopupWatch();
        setStoredToken(event.data.token);
        try {
          sessionStorage.removeItem('aurum_referral_code');
        } catch {}
        setGoogleLoading(false);
        setError(null);
        onSuccess();
        onClose();
      } else if (event.data?.type === 'AURUM_GOOGLE_AUTH_ERROR') {
        clearPopupWatch();
        setGoogleLoading(false);
        setError(event.data?.error || t('auth.googleFailed'));
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      clearPopupWatch();
    };
  }, [onSuccess, onClose, t]);

  if (!isOpen) return null;

  const isClientMode = mode === 'CLIENT_LOGIN' || mode === 'CLIENT_REGISTER';
  const isStandardAuth = mode === 'LOGIN' || mode === 'REGISTER';

  const switchMode = (next: AuthModalMode) => {
    setMode(next);
    setError(null);
    setSuccessMsg(null);
    setLoginPassword('');
    setRegPassword('');
    setRegConfirmPassword('');
    setResetPassword('');
    setResetConfirmPassword('');
    setCliPassword('');
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    const trimmedEmail = loginEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError(t('auth.emailInvalid'));
      return;
    }
    if (!loginPassword) {
      setError(t('auth.loginFailed'));
      return;
    }
    setLoading(true);
    try {
      if (mode === 'CLIENT_LOGIN') {
        await api.loginClient(trimmedEmail, loginPassword, rememberMe);
      } else {
        await api.login(trimmedEmail, loginPassword, rememberMe);
      }
      setLoginPassword('');
      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.message || t('auth.loginFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (!regFirstName.trim() || !regLastName.trim()) {
      setError(t('auth.nameRequired'));
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(regEmail.trim())) {
      setError(t('auth.emailInvalid'));
      return;
    }
    if (regPhone.trim().length < 6) {
      setError(t('auth.phoneInvalid'));
      return;
    }
    if (!meetsRegistrationPasswordComplexity(regPassword)) {
      setError(t('auth.passwordRegGuidance'));
      return;
    }
    if (regPassword !== regConfirmPassword) {
      setError(t('auth.passwordMismatch'));
      return;
    }
    if (!regTermsAccepted) {
      setError(t('auth.termsRequired'));
      return;
    }

    setLoading(true);
    try {
      await api.register({
        email: regEmail.trim(),
        phoneNumber: regPhone.trim(),
        password: regPassword,
        firstName: regFirstName.trim(),
        lastName: regLastName.trim(),
        city: MARKET_CONFIG.launchCity,
        payoutPhone: regPhone.trim(),
        termsAccepted: true,
        preferredLanguage: language,
        ...(regReferralCode.trim() ? { referralCode: regReferralCode.trim().toUpperCase() } : {}),
      });
      setRegPassword('');
      setRegConfirmPassword('');
      try {
        sessionStorage.removeItem('aurum_referral_code');
      } catch {}
      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.message || t('auth.registerFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleClientRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!meetsRegistrationPasswordComplexity(cliPassword)) {
      setError(t('auth.passwordRegGuidance'));
      return;
    }
    setLoading(true);
    try {
      await api.registerClient({
        businessName: (cliBusinessName || cliContactPerson).trim(),
        clientType: cliType,
        contactPerson: cliContactPerson.trim(),
        email: cliEmail.trim(),
        phoneNumber: cliPhone.trim(),
        country: cliCountry.trim(),
        businessDescription: cliDescription.trim(),
        password: cliPassword,
        preferredLanguage: language,
        ...(cliReferralCode.trim() ? { referralCode: cliReferralCode.trim().toUpperCase() } : {}),
      });
      try {
        sessionStorage.removeItem('aurum_referral_code');
      } catch {}
      onSuccess();
      onClose();
    } catch (err: any) {
      setError(err.message || t('auth.clientRegisterFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(forgotEmail.trim())) {
      setError(t('auth.emailInvalid'));
      return;
    }
    setLoading(true);
    try {
      const res = await api.forgotPassword(forgotEmail.trim());
      setForgotSubmitted(true);
      setSuccessMsg(t('auth.forgotPasswordSent') || res.message);
    } catch (err: any) {
      setError(err.message || t('auth.loginFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (!resetToken.trim()) {
      setError(t('auth.resetTokenRequired'));
      return;
    }
    if (!meetsStrongPasswordComplexity(resetPassword)) {
      setError(t('auth.passwordComplexityHint'));
      return;
    }
    if (resetPassword !== resetConfirmPassword) {
      setError(t('auth.passwordMismatch'));
      return;
    }

    setLoading(true);
    try {
      await api.resetPassword(resetToken.trim(), resetPassword);
      setResetDone(true);
      setSuccessMsg(t('auth.resetPasswordSuccess'));
      setResetPassword('');
      setResetConfirmPassword('');
    } catch (err: any) {
      setError(err.message || t('auth.loginFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleAuth = async () => {
    if (!googleAuthEnabled) {
      setError(t('auth.googleUnavailable'));
      return;
    }
    setError(null);
    setGoogleLoading(true);

    const intent: 'LOGIN' | 'REGISTER' | 'CLIENT_LOGIN' =
      mode === 'CLIENT_LOGIN' ? 'CLIENT_LOGIN' : mode === 'REGISTER' ? 'REGISTER' : 'LOGIN';

    const width = 520;
    const height = 640;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
    const authWindow = window.open(
      'about:blank',
      'aurum_google_oauth',
      `width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`
    );

    if (!authWindow) {
      setGoogleLoading(false);
      setError(t('auth.googlePopupBlocked'));
      return;
    }

    try {
      const res = await api.getGoogleAuthUrl({
        intent,
        lang: language,
        referralCode:
          intent === 'REGISTER' && regReferralCode.trim() ? regReferralCode.trim().toUpperCase() : undefined,
      });

      if (!res?.url) {
        authWindow.close();
        throw new Error(t('auth.googleUrlFailed'));
      }

      authWindow.location.href = res.url;

      if (popupWatchRef.current !== null) {
        window.clearInterval(popupWatchRef.current);
      }
      popupWatchRef.current = window.setInterval(() => {
        if (authWindow.closed) {
          if (popupWatchRef.current !== null) {
            window.clearInterval(popupWatchRef.current);
            popupWatchRef.current = null;
          }
          setGoogleLoading(false);
        }
      }, 500);
    } catch (err: any) {
      try {
        authWindow.close();
      } catch {}
      setGoogleLoading(false);
      setError(err.message || t('auth.googleUnavailable'));
    }
  };

  const headingTitle =
    mode === 'CLIENT_LOGIN'
      ? t('auth.clientLoginTitle')
      : mode === 'CLIENT_REGISTER'
      ? t('auth.clientRegisterTitle')
      : mode === 'FORGOT_PASSWORD'
      ? t('auth.forgotPasswordTitle')
      : mode === 'RESET_PASSWORD'
      ? t('auth.resetPasswordTitle')
      : mode === 'REGISTER'
      ? t('auth.createAccount')
      : t('auth.welcomeBack');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="aurum-auth-heading"
    >
      <div className="relative w-full max-w-md bg-[#101827] border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden text-slate-200">
        {/* Minimalist AURUM Header */}
        <div className="flex items-center justify-between px-6 py-5 border-b border-slate-800/80 bg-[#0c121e]">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#e7c985] to-[#b89345] flex items-center justify-center font-bold text-[#0c121e] text-sm shadow-sm">
              A
            </div>
            <div>
              <div className="text-[10px] font-mono tracking-widest uppercase text-amber-400/90">AURUM</div>
              <h2 id="aurum-auth-heading" className="text-base font-bold text-white font-display leading-tight">
                {headingTitle}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            aria-label={t('common.closeModal')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Minimalist Mode Tabs only for Client Portal workflows */}
        {isClientMode && (
          <div className="flex border-b border-slate-800 text-xs font-semibold">
            <button
              type="button"
              onClick={() => switchMode('CLIENT_LOGIN')}
              className={`flex-1 py-3 text-center transition-colors ${
                mode === 'CLIENT_LOGIN'
                  ? 'text-amber-400 border-b-2 border-amber-400 bg-slate-900/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('auth.submitLogin')}
            </button>
            <button
              type="button"
              onClick={() => switchMode('CLIENT_REGISTER')}
              className={`flex-1 py-3 text-center transition-colors ${
                mode === 'CLIENT_REGISTER'
                  ? 'text-amber-400 border-b-2 border-amber-400 bg-slate-900/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {t('auth.submitRegister')}
            </button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mx-6 mt-5 p-3 rounded-xl bg-red-950/60 border border-red-800/80 text-xs text-red-200 flex items-start gap-2"
          >
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div
            role="status"
            className="mx-6 mt-5 p-3 rounded-xl bg-emerald-950/60 border border-emerald-800/80 text-xs text-emerald-200 flex items-start gap-2"
          >
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* 1. LOGIN & CLIENT_LOGIN */}
        {(mode === 'LOGIN' || mode === 'CLIENT_LOGIN') && (
          <form onSubmit={handleLogin} className="p-6 space-y-4">
            <div>
              <label htmlFor="auth-login-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                {t('auth.email')}
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-login-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  placeholder={mode === 'CLIENT_LOGIN' ? 'finance@entreprise.cd' : 'membre@aurum.cd'}
                  className="w-full pl-9 pr-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label htmlFor="auth-login-password" className="block text-xs font-medium text-slate-300">
                  {t('auth.password')}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setForgotEmail(loginEmail);
                    switchMode('FORGOT_PASSWORD');
                  }}
                  className="text-[11px] font-medium text-amber-400 hover:text-amber-300 transition-colors"
                >
                  {t('auth.forgotPasswordLink')}
                </button>
              </div>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-login-password"
                  type={showLoginPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full pl-9 pr-10 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowLoginPassword((prev) => !prev)}
                  className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200 transition-colors"
                  aria-label={showLoginPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                >
                  {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                id="auth-remember-me"
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 text-amber-400 focus:ring-amber-400"
              />
              <span>{t('auth.rememberMe')}</span>
            </label>

            <button
              type="submit"
              disabled={loading || googleLoading}
              className="w-full py-2.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-md disabled:opacity-50"
            >
              {loading ? t('common.loading') : t('auth.submitLogin')}
            </button>

            {googleAuthEnabled && (
              <>
                <div className="flex items-center gap-3 pt-1">
                  <div className="flex-1 border-t border-slate-800" />
                  <span className="text-[11px] text-slate-500 uppercase tracking-wider">{t('common.or')}</span>
                  <div className="flex-1 border-t border-slate-800" />
                </div>

                <button
                  type="button"
                  disabled={loading || googleLoading}
                  onClick={handleGoogleAuth}
                  className="w-full py-2.5 px-3 text-xs font-semibold text-slate-200 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded-xl transition-all flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <GoogleMark />
                  <span>{googleLoading ? t('common.loading') : t('auth.googleContinue')}</span>
                </button>
              </>
            )}

            {isStandardAuth && (
              <div className="pt-2 border-t border-slate-800/80 text-center text-xs text-slate-400">
                <span>{t('auth.noAccountRegister')} </span>
                <button
                  type="button"
                  onClick={() => switchMode('REGISTER')}
                  className="font-semibold text-amber-400 hover:text-amber-300 transition-colors"
                >
                  {t('auth.submitRegister')}
                </button>
              </div>
            )}
          </form>
        )}

        {/* 2. MINIMALIST REGISTER */}
        {mode === 'REGISTER' && (
          <form onSubmit={handleRegister} className="p-6 space-y-3.5 max-h-[75vh] overflow-y-auto">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="auth-reg-firstname" className="block text-xs font-medium text-slate-300 mb-1">
                  {t('auth.firstName')}
                </label>
                <div className="relative">
                  <User className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    id="auth-reg-firstname"
                    type="text"
                    required
                    autoComplete="given-name"
                    value={regFirstName}
                    onChange={(e) => setRegFirstName(e.target.value)}
                    placeholder="Patrick"
                    className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="auth-reg-lastname" className="block text-xs font-medium text-slate-300 mb-1">
                  {t('auth.lastName')}
                </label>
                <input
                  id="auth-reg-lastname"
                  type="text"
                  required
                  autoComplete="family-name"
                  value={regLastName}
                  onChange={(e) => setRegLastName(e.target.value)}
                  placeholder="Kabasele"
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
              </div>
            </div>

            <div>
              <label htmlFor="auth-reg-email" className="block text-xs font-medium text-slate-300 mb-1">
                {t('auth.email')}
              </label>
              <div className="relative">
                <Mail className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-reg-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  placeholder="nom@domaine.cd"
                  className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
              </div>
            </div>

            <div>
              <label htmlFor="auth-reg-phone" className="block text-xs font-medium text-slate-300 mb-1">
                {t('auth.phone')}
              </label>
              <div className="relative">
                <Phone className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-reg-phone"
                  type="tel"
                  required
                  autoComplete="tel"
                  value={regPhone}
                  onChange={(e) => setRegPhone(e.target.value)}
                  placeholder="+243 81 000 0000"
                  className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono focus:outline-none focus:border-amber-400 transition-colors"
                />
              </div>
            </div>

            <div>
              <label htmlFor="auth-reg-password" className="block text-xs font-medium text-slate-300 mb-1">
                {t('auth.passwordMin8')}
              </label>
              <div className="relative">
                <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-reg-password"
                  type={showRegPassword ? 'text' : 'password'}
                  required
                  minLength={10}
                  autoComplete="new-password"
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full pl-8 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowRegPassword((prev) => !prev)}
                  className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200 transition-colors"
                  aria-label={showRegPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                >
                  {showRegPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {regPassword.length > 0 && (
                <div className="mt-1.5 flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">{t('auth.passwordStrengthLabel')}:</span>
                  <span
                    className={`font-semibold ${
                      meetsStrongPasswordComplexity(regPassword)
                        ? 'text-emerald-400'
                        : meetsRegistrationPasswordComplexity(regPassword)
                        ? 'text-amber-300'
                        : 'text-red-400'
                    }`}
                  >
                    {meetsStrongPasswordComplexity(regPassword)
                      ? t('auth.passwordStrengthStrong')
                      : meetsRegistrationPasswordComplexity(regPassword)
                      ? t('auth.passwordStrengthFair')
                      : t('auth.passwordStrengthWeak')}
                  </span>
                </div>
              )}
              <p className="mt-1 text-[11px] text-slate-400 leading-snug">{t('auth.passwordRegGuidance')}</p>
            </div>

            <div>
              <label htmlFor="auth-reg-confirm" className="block text-xs font-medium text-slate-300 mb-1">
                {t('auth.confirmPasswordLabel')}
              </label>
              <div className="relative">
                <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-reg-confirm"
                  type={showRegConfirmPassword ? 'text' : 'password'}
                  required
                  minLength={10}
                  autoComplete="new-password"
                  value={regConfirmPassword}
                  onChange={(e) => setRegConfirmPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full pl-8 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowRegConfirmPassword((prev) => !prev)}
                  className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200 transition-colors"
                  aria-label={showRegConfirmPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                >
                  {showRegConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="pt-1">
              <label className="flex items-start gap-2.5 text-[11px] text-slate-300 cursor-pointer leading-relaxed">
                <input
                  type="checkbox"
                  checked={regTermsAccepted}
                  onChange={(e) => setRegTermsAccepted(e.target.checked)}
                  className="mt-0.5 rounded border-slate-600 bg-slate-900 text-amber-400 focus:ring-amber-400"
                />
                <span>
                  {t('auth.termsAcceptLabel')}{' '}
                  {onOpenLegal && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.preventDefault();
                        onOpenLegal('TERMS');
                      }}
                      className="text-amber-400 underline hover:text-amber-300 font-medium"
                    >
                      {t('footer.terms')}
                    </button>
                  )}
                </span>
              </label>
            </div>

            <button
              type="submit"
              disabled={loading || googleLoading}
              className="w-full py-2.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-md disabled:opacity-50"
            >
              {loading ? t('common.loading') : t('auth.submitRegister')}
            </button>

            {googleAuthEnabled && (
              <>
                <div className="flex items-center gap-3 pt-0.5">
                  <div className="flex-1 border-t border-slate-800" />
                  <span className="text-[11px] text-slate-500 uppercase tracking-wider">{t('common.or')}</span>
                  <div className="flex-1 border-t border-slate-800" />
                </div>

                <button
                  type="button"
                  disabled={loading || googleLoading}
                  onClick={handleGoogleAuth}
                  className="w-full py-2.5 px-3 text-xs font-semibold text-slate-200 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded-xl transition-all flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <GoogleMark />
                  <span>{googleLoading ? t('common.loading') : t('auth.googleContinue')}</span>
                </button>
              </>
            )}

            <p className="text-[11px] text-slate-500 text-center leading-relaxed">
              {t('auth.postRegProfileHint')}
            </p>

            <div className="pt-2 border-t border-slate-800/80 text-center text-xs text-slate-400">
              <span>{t('auth.haveAccountLogin')} </span>
              <button
                type="button"
                onClick={() => switchMode('LOGIN')}
                className="font-semibold text-amber-400 hover:text-amber-300 transition-colors"
              >
                {t('auth.submitLogin')}
              </button>
            </div>
          </form>
        )}

        {/* 3. FORGOT PASSWORD */}
        {mode === 'FORGOT_PASSWORD' && (
          <form onSubmit={handleForgotPassword} className="p-6 space-y-4">
            <p className="text-xs text-slate-300 leading-relaxed">{t('auth.forgotPasswordDesc')}</p>

            <div>
              <label htmlFor="auth-forgot-email" className="block text-xs font-medium text-slate-300 mb-1.5">
                {t('auth.email')}
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  id="auth-forgot-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  placeholder="membre@aurum.cd"
                  className="w-full pl-9 pr-3 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400 transition-colors"
                />
              </div>
            </div>

            {!forgotSubmitted && (
              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-md disabled:opacity-50"
              >
                {loading ? t('common.submitting') : t('auth.sendResetLink')}
              </button>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-slate-800/80 text-xs">
              <button
                type="button"
                onClick={() => switchMode('LOGIN')}
                className="text-slate-400 hover:text-white flex items-center gap-1 transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{t('auth.backToLogin')}</span>
              </button>
              <button
                type="button"
                onClick={() => switchMode('RESET_PASSWORD')}
                className="text-amber-400 hover:text-amber-300 font-medium transition-colors"
              >
                {t('auth.haveResetTokenLink')}
              </button>
            </div>
          </form>
        )}

        {/* 4. RESET PASSWORD */}
        {mode === 'RESET_PASSWORD' && (
          <form onSubmit={handleResetPassword} className="p-6 space-y-4">
            <p className="text-xs text-slate-300 leading-relaxed">{t('auth.resetPasswordDesc')}</p>

            {!resetDone && (
              <>
                <div>
                  <label htmlFor="auth-reset-token" className="block text-xs font-medium text-slate-300 mb-1">
                    {t('auth.resetTokenLabel')}
                  </label>
                  <div className="relative">
                    <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      id="auth-reset-token"
                      type="text"
                      required
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value)}
                      placeholder="token..."
                      className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono focus:outline-none focus:border-amber-400"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="auth-reset-pwd" className="block text-xs font-medium text-slate-300 mb-1">
                    {t('auth.newPasswordLabel')}
                  </label>
                  <div className="relative">
                    <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      id="auth-reset-pwd"
                      type={showResetPassword ? 'text' : 'password'}
                      required
                      minLength={12}
                      autoComplete="new-password"
                      value={resetPassword}
                      onChange={(e) => setResetPassword(e.target.value)}
                      placeholder="••••••••••••"
                      className="w-full pl-8 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                    />
                    <button
                      type="button"
                      onClick={() => setShowResetPassword((prev) => !prev)}
                      className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200"
                      aria-label={showResetPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                    >
                      {showResetPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">{t('auth.passwordComplexityHint')}</p>
                </div>

                <div>
                  <label htmlFor="auth-reset-confirm" className="block text-xs font-medium text-slate-300 mb-1">
                    {t('auth.confirmPasswordLabel')}
                  </label>
                  <div className="relative">
                    <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      id="auth-reset-confirm"
                      type={showResetConfirmPassword ? 'text' : 'password'}
                      required
                      minLength={12}
                      autoComplete="new-password"
                      value={resetConfirmPassword}
                      onChange={(e) => setResetConfirmPassword(e.target.value)}
                      placeholder="••••••••••••"
                      className="w-full pl-8 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                    />
                    <button
                      type="button"
                      onClick={() => setShowResetConfirmPassword((prev) => !prev)}
                      className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200"
                      aria-label={showResetConfirmPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                    >
                      {showResetConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full py-2.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] hover:to-[#b89345] rounded-xl transition-all shadow-md disabled:opacity-50"
                >
                  {loading ? t('common.saving') : t('auth.resetPasswordSubmit')}
                </button>
              </>
            )}

            <div className="pt-2 border-t border-slate-800/80 text-center">
              <button
                type="button"
                onClick={() => switchMode('LOGIN')}
                className="text-xs font-semibold text-amber-400 hover:text-amber-300 transition-colors"
              >
                {t('auth.backToLogin')}
              </button>
            </div>
          </form>
        )}

        {/* 5. DEDICATED EXTERNAL CLIENT REGISTRATION */}
        {mode === 'CLIENT_REGISTER' && (
          <form onSubmit={handleClientRegister} className="p-6 space-y-3 max-h-[68vh] overflow-y-auto">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">
                {t('auth.clientTypeLabel')}
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setCliType('BUSINESS')}
                  className={`py-1.5 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                    cliType === 'BUSINESS'
                      ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('auth.clientTypeBusiness')}
                </button>
                <button
                  type="button"
                  onClick={() => setCliType('INDIVIDUAL')}
                  className={`py-1.5 px-3 rounded-xl text-xs font-semibold border transition-colors ${
                    cliType === 'INDIVIDUAL'
                      ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {t('auth.clientTypeIndividual')}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.businessName')}</label>
              <div className="relative">
                <Building2 className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                <input
                  type="text"
                  required
                  value={cliBusinessName}
                  onChange={(e) => setCliBusinessName(e.target.value)}
                  placeholder={cliType === 'INDIVIDUAL' ? 'Chancelle Mbemba Conseil' : 'Kinshasa Retail Insights SARL'}
                  className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.contactPerson')}</label>
                <div className="relative">
                  <User className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                  <input
                    type="text"
                    required
                    value={cliContactPerson}
                    onChange={(e) => setCliContactPerson(e.target.value)}
                    placeholder="Chancelle Mbemba"
                    className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  {t('auth.country')}
                </label>
                <div className="relative">
                  <Globe className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                  <input
                    type="text"
                    required
                    value={cliCountry}
                    onChange={(e) => setCliCountry(e.target.value)}
                    placeholder={t('auth.countryPlaceholder')}
                    className="w-full pl-8 pr-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.email')}</label>
                <input
                  type="email"
                  required
                  value={cliEmail}
                  onChange={(e) => setCliEmail(e.target.value)}
                  placeholder="ops@entreprise.cd"
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.phone')}</label>
                <input
                  type="tel"
                  required
                  value={cliPhone}
                  onChange={(e) => setCliPhone(e.target.value)}
                  placeholder="+243 81 000 0000"
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono focus:outline-none focus:border-amber-400"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.businessDesc')}</label>
              <textarea
                rows={2}
                required
                value={cliDescription}
                onChange={(e) => setCliDescription(e.target.value)}
                placeholder={t('auth.businessDescPlaceholder')}
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.passwordMin8')}</label>
              <div className="relative">
                <input
                  type={showCliPassword ? 'text' : 'password'}
                  required
                  minLength={10}
                  value={cliPassword}
                  onChange={(e) => setCliPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full pl-3 pr-10 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
                <button
                  type="button"
                  onClick={() => setShowCliPassword((prev) => !prev)}
                  className="absolute right-2.5 top-2 p-0.5 text-slate-400 hover:text-slate-200"
                  aria-label={showCliPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                >
                  {showCliPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">{t('auth.referralCode')}</label>
              <input
                type="text"
                value={cliReferralCode}
                onChange={(e) => setCliReferralCode(e.target.value.toUpperCase())}
                placeholder="AUR-XXXXXXXX"
                className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-amber-300 font-mono focus:outline-none focus:border-amber-400"
              />
            </div>

            <div className="text-[11px] text-slate-400 leading-tight">
              {t('auth.clientPendingNotice')}
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 text-xs font-semibold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl transition-all shadow-md disabled:opacity-50"
            >
              {loading ? t('common.loading') : t('auth.submitRegister')}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

function GoogleMark() {
  return (
    <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-8.97z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"
      />
    </svg>
  );
}
