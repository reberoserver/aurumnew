import React, { Suspense, useState, useEffect, useRef } from 'react';
import { User, Wallet, MembershipPlan, TaskCategory, ExternalClient, ClientFundingAccount } from './types.ts';
import type { PaymentChannelAuditItem } from './config/market.ts';
import { api, getStoredToken } from './api.ts';
import { Navbar, AppView } from './components/Navbar.tsx';
import { Footer } from './components/Footer.tsx';
import { PublicLanding } from './components/PublicLanding.tsx';
const MemberDashboard = React.lazy(() =>
  import('./components/MemberDashboard.tsx').then((m) => ({ default: m.MemberDashboard }))
);
const AdminDashboard = React.lazy(() =>
  import('./components/AdminDashboard.tsx').then((m) => ({ default: m.AdminDashboard }))
);
const ClientDashboard = React.lazy(() =>
  import('./components/ClientDashboard.tsx').then((m) => ({ default: m.ClientDashboard }))
);
import { AuthModal, AuthModalMode } from './components/AuthModal.tsx';
import { LegalModal } from './components/LegalModals.tsx';
import { UnauthorizedAccessView } from './components/rbac/PermissionGate.tsx';
import { APP_VERSION, APP_RELEASE_DATE } from './version.ts';
import { LanguageProvider, useLanguage } from './i18n/LanguageContext.tsx';

export default function App() {
  return (
    <LanguageProvider>
      <AurumShell />
    </LanguageProvider>
  );
}

function AurumShell() {
  const { t, language, hydrateUserLanguage, tStatus } = useLanguage();
  const didMountLangRef = useRef(false);
  const [user, setUser] = useState<User | null>(null);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [clientProfile, setClientProfile] = useState<ExternalClient | null>(null);
  const [clientFundingAccount, setClientFundingAccount] = useState<ClientFundingAccount | null>(null);
  const [plans, setPlans] = useState<MembershipPlan[]>([]);
  const [categories, setCategories] = useState<TaskCategory[]>([]);
  const [paymentCompatibility, setPaymentCompatibility] = useState<PaymentChannelAuditItem[] | undefined>(undefined);
  const [googleAuthEnabled, setGoogleAuthEnabled] = useState(false);
  const [pesapalEnabled, setPesapalEnabled] = useState(false);
  const [loading, setLoading] = useState(true);

  // Navigation & Modal states
  const [currentView, setCurrentView] = useState<AppView>('LANDING');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode>('LOGIN');
  const [initialResetToken, setInitialResetToken] = useState<string>('');
  const [legalTopic, setLegalTopic] = useState<string | null>(null);
  const [paymentBanner, setPaymentBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [initialReferralCode, setInitialReferralCode] = useState<string>(() => {
    try {
      return sessionStorage.getItem('aurum_referral_code') || '';
    } catch {
      return '';
    }
  });

  useEffect(() => {
    initApp();
  }, []);

  useEffect(() => {
    if (!didMountLangRef.current) {
      didMountLangRef.current = true;
      return;
    }
    let cancelled = false;
    Promise.all([api.getPlans(), api.getCategories()])
      .then(([plansRes, catsRes]) => {
        if (!cancelled) {
          setPlans(plansRes.plans);
          setCategories(catsRes.categories);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [language]);

  const resolveDefaultDashboard = (targetUser?: User | null): AppView => {
    if (!targetUser) return 'LANDING';
    if (targetUser.canAccessAdmin) {
      return 'ADMIN_DASHBOARD';
    }
    if (targetUser.roles.includes('ROLE_CLIENT')) {
      return 'CLIENT_DASHBOARD';
    }
    return 'MEMBER_DASHBOARD';
  };

  useEffect(() => {
    const syncAdminHash = () => {
      if (window.location.hash.startsWith('#admin') && user) {
        setCurrentView('ADMIN_DASHBOARD');
      }
    };
    window.addEventListener('hashchange', syncAdminHash);
    return () => window.removeEventListener('hashchange', syncAdminHash);
  }, [user]);

  const initApp = async () => {
    setLoading(true);
    try {
      const [plansRes, catsRes, featRes] = await Promise.all([
        api.getPlans(),
        api.getCategories(),
        api.getSystemFeatures(),
      ]);
      setPlans(plansRes.plans);
      setCategories(catsRes.categories);
      const systemPesapalEnabled = Boolean(featRes?.pesapalEnabled);
      setGoogleAuthEnabled(Boolean(featRes?.googleAuthEnabled));
      setPesapalEnabled(systemPesapalEnabled);
      if (Array.isArray(featRes.paymentCompatibility)) {
        setPaymentCompatibility(featRes.paymentCompatibility as unknown as PaymentChannelAuditItem[]);
      }

      let authenticatedUser: User | null = null;
      const token = getStoredToken();
      if (token) {
        try {
          const meRes = await api.getMe();
          if (meRes.authenticated && meRes.user) {
            setUser(meRes.user);
            setWallet(meRes.wallet || null);
            setClientProfile(meRes.client || null);
            setClientFundingAccount(meRes.clientFundingAccount || null);
            authenticatedUser = meRes.user;
            const prefLang = meRes.user?.profile?.preferred_language || meRes.preferredLanguage;
            if (prefLang) {
              hydrateUserLanguage(prefLang);
            }
          }
        } catch {
          setUser(null);
          setWallet(null);
          setClientProfile(null);
          setClientFundingAccount(null);
        }
      }

      // Handle redirect return from non-popup Google OAuth fallback
      const params = new URLSearchParams(window.location.search);
      const googleAuthReturn = params.get('google_auth');
      if (googleAuthReturn === 'success' && authenticatedUser) {
        try {
          sessionStorage.removeItem('aurum_referral_code');
        } catch {}
        setCurrentView(resolveDefaultDashboard(authenticatedUser));
        window.history.replaceState({}, '', window.location.pathname || '/');
      }

      // Handle ?reset_token= password reset / account invite link cleanly
      const urlResetToken = params.get('reset_token') || params.get('invite_token');
      if (urlResetToken && urlResetToken.trim()) {
        setInitialResetToken(urlResetToken.trim());
        setAuthModalMode('RESET_PASSWORD');
        setAuthModalOpen(true);
        window.history.replaceState({}, '', window.location.pathname || '/');
      }

      // Capture ?ref=CODE invite link parameter cleanly
      const urlRefCode = params.get('ref');
      if (urlRefCode && urlRefCode.trim()) {
        const cleanRef = urlRefCode.trim().toUpperCase();
        setInitialReferralCode(cleanRef);
        try {
          sessionStorage.setItem('aurum_referral_code', cleanRef);
        } catch {}
        if (!authenticatedUser && !urlResetToken) {
          setAuthModalMode('REGISTER');
          setAuthModalOpen(true);
        }
      }

      // Handle redirect return from Pesapal Checkout Callback (Membership OR Client Deposit)
      const paymentStatus = params.get('payment_status');
      const paymentPurpose = params.get('payment_purpose');
      const orderTrackingId = params.get('OrderTrackingId');
      if (paymentStatus || orderTrackingId) {
        const isClientDepositReturn =
          paymentPurpose === 'CLIENT_DEPOSIT' ||
          Boolean(authenticatedUser?.roles?.includes('ROLE_CLIENT'));

        if (!systemPesapalEnabled || String(paymentStatus || '').toUpperCase() === 'TEMPORARILY_UNAVAILABLE') {
          setPaymentBanner({
            type: 'info',
            text: t('app.banner.pesapalUnavailable'),
          });
        } else {
          let resolvedStatus = orderTrackingId ? '' : (paymentStatus || '').toUpperCase();

          if (orderTrackingId && authenticatedUser) {
            try {
              const verifyRes = isClientDepositReturn
                ? await api.verifyClientDepositStatus(orderTrackingId)
                : await api.verifyPesapalStatus(orderTrackingId);
              const authoritativeOk = isClientDepositReturn
                ? Boolean(verifyRes.verified && verifyRes.depositCredited && verifyRes.depositRecordStatus === 'SUCCESSFUL')
                : Boolean(verifyRes.verified && verifyRes.subscriptionActivated && verifyRes.paymentRecordStatus === 'SUCCESSFUL');
              resolvedStatus = authoritativeOk
                ? 'COMPLETED'
                : String(verifyRes.paymentStatus || verifyRes.depositRecordStatus || verifyRes.paymentRecordStatus || 'PENDING').toUpperCase();
            } catch {
              resolvedStatus = 'VERIFICATION_FAILED';
            }
            await refreshUserData();
          } else if (!orderTrackingId && resolvedStatus === 'COMPLETED') {
            // Never display verified completion from unauthenticated or reference-less URL query params
            resolvedStatus = 'PENDING';
          }

          const refSuffix = orderTrackingId
            ? ` (${t('common.reference')}: ${orderTrackingId})`
            : '';
          if (resolvedStatus === 'COMPLETED') {
            setPaymentBanner({
              type: 'success',
              text: isClientDepositReturn
                ? t('app.banner.clientDepositOk', { ref: refSuffix })
                : t('app.banner.membershipOk', { ref: refSuffix }),
            });
          } else if (
            resolvedStatus === 'FAILED' ||
            resolvedStatus === 'REVERSED' ||
            resolvedStatus === 'REFUNDED' ||
            resolvedStatus === 'VERIFICATION_FAILED' ||
            resolvedStatus === 'ERROR' ||
            resolvedStatus === 'MISSING_REFERENCE'
          ) {
            setPaymentBanner({
              type: 'error',
              text: isClientDepositReturn
                ? t('app.banner.clientDepositFail', { status: tStatus(resolvedStatus), ref: refSuffix })
                : t('app.banner.membershipFail', { status: tStatus(resolvedStatus), ref: refSuffix }),
            });
          } else {
            setPaymentBanner({
              type: 'info',
              text: isClientDepositReturn
                ? t('app.banner.clientDepositPending', { ref: refSuffix })
                : t('app.banner.membershipPending', { ref: refSuffix }),
            });
          }
        }

        if (authenticatedUser) {
          setCurrentView(isClientDepositReturn ? 'CLIENT_DASHBOARD' : 'MEMBER_DASHBOARD');
        }
        window.history.replaceState({}, '', window.location.pathname || '/');
      } else if (authenticatedUser && window.location.hash.startsWith('#admin')) {
        setCurrentView('ADMIN_DASHBOARD');
      }
    } catch (err) {
      console.error('Initialization error:', err);
    } finally {
      setLoading(false);
    }
  };

  const refreshUserData = async (): Promise<User | null> => {
    try {
      const meRes = await api.getMe();
      if (meRes.authenticated && meRes.user) {
        setUser(meRes.user);
        setWallet(meRes.wallet || null);
        setClientProfile(meRes.client || null);
        setClientFundingAccount(meRes.clientFundingAccount || null);
        const prefLang = meRes.user?.profile?.preferred_language || meRes.preferredLanguage;
        if (prefLang) {
          hydrateUserLanguage(prefLang);
        }
        return meRes.user;
      } else {
        setUser(null);
        setWallet(null);
        setClientProfile(null);
        setClientFundingAccount(null);
        return null;
      }
    } catch {
      setUser(null);
      setWallet(null);
      setClientProfile(null);
      setClientFundingAccount(null);
      return null;
    }
  };

  const handleOpenAuth = (mode: AuthModalMode) => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  };

  const handleAuthSuccess = async () => {
    const refreshedUser = await refreshUserData();
    setCurrentView(resolveDefaultDashboard(refreshedUser));
  };

  const handleLogout = async () => {
    await api.logout();
    setUser(null);
    setWallet(null);
    setClientProfile(null);
    setClientFundingAccount(null);
    setCurrentView('LANDING');
  };

  const handleSelectPlan = (planId: string) => {
    if (!user) {
      handleOpenAuth('REGISTER');
    } else if (user.roles.includes('ROLE_CLIENT') && !user.roles.includes('ROLE_MEMBER')) {
      setCurrentView('CLIENT_DASHBOARD');
    } else {
      setCurrentView('MEMBER_DASHBOARD');
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#0c121e] flex items-center justify-center text-slate-400">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#e7c985] to-[#b89345] flex items-center justify-center font-bold text-[#0c121e] text-lg animate-pulse">
            A
          </div>
          <div className="text-xs font-mono tracking-widest text-amber-300/80 uppercase">
            {t('common.initializing')}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#0c121e] text-slate-100 selection:bg-amber-400/20 selection:text-amber-200">
      
      {/* Top Bar Contract Navigation */}
      <Navbar
        user={user}
        currentView={currentView}
        onNavigate={setCurrentView}
        onOpenAuth={handleOpenAuth}
        onLogout={handleLogout}
        onOpenLegal={setLegalTopic}
      />

      {/* Main View Area */}
      <main className="flex-1">
        {paymentBanner && (
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
            <div
              className={`p-4 rounded-xl text-xs flex items-center justify-between gap-3 border ${
                paymentBanner.type === 'success'
                  ? 'bg-emerald-950/70 border-emerald-700 text-emerald-200'
                  : paymentBanner.type === 'error'
                  ? 'bg-red-950/70 border-red-700 text-red-200'
                  : 'bg-amber-950/70 border-amber-700 text-amber-200'
              }`}
            >
              <span>{paymentBanner.text}</span>
              <button
                onClick={() => setPaymentBanner(null)}
                className="text-xs opacity-75 hover:opacity-100 font-bold"
              >
                ✕
              </button>
            </div>
          </div>
        )}
        {currentView === 'LANDING' && (
          <PublicLanding
            plans={plans}
            categories={categories}
            paymentCompatibility={paymentCompatibility}
            pesapalEnabled={pesapalEnabled}
            onOpenAuth={handleOpenAuth}
            onOpenLegal={setLegalTopic}
            onSelectPlan={handleSelectPlan}
          />
        )}

        <Suspense
          fallback={
            <div className="min-h-[60vh] flex items-center justify-center text-slate-400">
              <div className="text-xs font-mono tracking-widest text-amber-300/80 uppercase">
                {t('common.initializing')}
              </div>
            </div>
          }
        >
          {currentView === 'MEMBER_DASHBOARD' && user && (
            <MemberDashboard
              user={user}
              wallet={wallet}
              plans={plans}
              pesapalEnabled={pesapalEnabled}
              onRefreshUser={refreshUserData}
              onOpenLegal={setLegalTopic}
            />
          )}

          {currentView === 'CLIENT_DASHBOARD' && user && (
            <ClientDashboard
              user={user}
              initialClient={clientProfile}
              initialFundingAccount={clientFundingAccount}
              pesapalEnabled={pesapalEnabled}
              onRefreshUser={refreshUserData}
            />
          )}

          {currentView === 'ADMIN_DASHBOARD' && user && (
            user.canAccessAdmin ? (
              <AdminDashboard
                user={user}
                onRefresh={refreshUserData}
              />
            ) : (
              <div className="max-w-4xl mx-auto px-4 py-12">
                <UnauthorizedAccessView
                  onBack={() => {
                    window.location.hash = '';
                    setCurrentView(resolveDefaultDashboard(user));
                  }}
                />
              </div>
            )
          )}
        </Suspense>
      </main>

      {/* Professional Fintech Footer */}
      <Footer onOpenLegal={setLegalTopic} />

      {/* Modals */}
      <AuthModal
        isOpen={authModalOpen}
        initialMode={authModalMode}
        initialReferralCode={initialReferralCode}
        initialResetToken={initialResetToken}
        googleAuthEnabled={googleAuthEnabled}
        onOpenLegal={setLegalTopic}
        onClose={() => setAuthModalOpen(false)}
        onSuccess={handleAuthSuccess}
      />

      <LegalModal
        topic={legalTopic}
        onClose={() => setLegalTopic(null)}
      />

      {user?.mustRotatePassword && (
        <PasswordRotationModal
          userEmail={user.email}
          onRotated={refreshUserData}
          onLogout={handleLogout}
        />
      )}

      {import.meta.env.DEV && <DevReleaseDownloader />}
    </div>
  );
}

interface PasswordRotationModalProps {
  userEmail: string;
  onRotated: () => Promise<any>;
  onLogout: () => Promise<void>;
}

function PasswordRotationModal({ userEmail, onRotated, onLogout }: PasswordRotationModalProps) {
  const { t } = useLanguage();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (newPassword.length < 12) {
      setErrorMsg(t('app.passwordRotation.errLength'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg(t('app.passwordRotation.errMismatch'));
      return;
    }
    setSubmitting(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      await onRotated();
    } catch (err: any) {
      setErrorMsg(err?.message || t('app.passwordRotation.errFail'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl bg-[#111927] border border-amber-500/50 p-6 shadow-2xl space-y-4 text-xs">
        <div className="space-y-1 border-b border-slate-800 pb-3">
          <div className="text-[10px] font-mono uppercase tracking-wider text-amber-400">
            {t('app.passwordRotation.eyebrow', {
              env: t('app.passwordRotation.envLive'),
            })}
          </div>
          <h3 className="text-base font-bold text-white font-display">
            {t('app.passwordRotation.title')}
          </h3>
          <p className="text-slate-400 leading-relaxed">
            {t('app.passwordRotation.desc', { email: userEmail })}
          </p>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-950/60 border border-red-800 text-red-200">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-slate-300 font-medium mb-1">
              {t('app.passwordRotation.currentLabel')}
            </label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
          </div>
          <div>
            <label className="block text-slate-300 font-medium mb-1">
              {t('app.passwordRotation.newLabel')}
            </label>
            <input
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
          </div>
          <div>
            <label className="block text-slate-300 font-medium mb-1">
              {t('app.passwordRotation.confirmLabel')}
            </label>
            <input
              type="password"
              required
              minLength={12}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
          </div>

          <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={onLogout}
              className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300"
            >
              {t('nav.signOut')}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 rounded-xl bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold disabled:opacity-50"
            >
              {submitting ? t('app.passwordRotation.submittingBtn') : t('app.passwordRotation.submitBtn')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface ReleasePackageMeta {
  fileName: string;
  sizeBytes?: number;
  sha256?: string;
}

interface DevReleaseInfo {
  version: string;
  releaseDate: string;
  packages: {
    cpanel: ReleasePackageMeta;
    development: ReleasePackageMeta;
    migrations: ReleasePackageMeta;
  };
  archivedVersions: string[];
}

function DevReleaseDownloader() {
  const [hidden, setHidden] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [releaseInfo, setReleaseInfo] = useState<DevReleaseInfo>({
    version: APP_VERSION,
    releaseDate: APP_RELEASE_DATE,
    packages: {
      cpanel: { fileName: `aurum-cpanel-release-v${APP_VERSION}.zip` },
      development: { fileName: `aurum-development-complete-v${APP_VERSION}.zip` },
      migrations: { fileName: `aurum-db-migrations-v${APP_VERSION}.zip` },
    },
    archivedVersions: [APP_VERSION],
  });
  const [selectedVersion, setSelectedVersion] = useState<string>(APP_VERSION);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let cancelled = false;
    fetch('/api/dev/release-info', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && data.version && data.packages) {
          setReleaseInfo(data);
          setSelectedVersion(data.version);
        }
      })
      .catch(() => {
        // fallback to bundled APP_VERSION
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!import.meta.env.DEV || hidden) return null;

  const activeVersion = selectedVersion || releaseInfo.version;
  const isLatest = activeVersion === releaseInfo.version;
  const cpanelFile = isLatest ? releaseInfo.packages.cpanel.fileName : `aurum-cpanel-release-v${activeVersion}.zip`;
  const devFile = isLatest ? releaseInfo.packages.development.fileName : `aurum-development-complete-v${activeVersion}.zip`;
  const sqlFile = isLatest ? releaseInfo.packages.migrations.fileName : `aurum-db-migrations-v${activeVersion}.zip`;

  const formatSize = (bytes?: number) => {
    if (!bytes) return '';
    if (bytes >= 1024 * 1024) return ` (${(bytes / (1024 * 1024)).toFixed(2)} MB)`;
    return ` (${Math.round(bytes / 1024)} KB)`;
  };

  const handleDownload = async (fileName: string) => {
    setDownloading(fileName);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/dev/download/${fileName}`, { credentials: 'include' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setStatusMsg(`Downloaded ${fileName} (${(blob.size / (1024 * 1024)).toFixed(2)} MB)`);
    } catch (err: any) {
      setStatusMsg(`Download blocked or failed: ${err?.message || 'Try opening Preview in a new tab first.'}`);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <div className="fixed bottom-4 right-4 z-50 w-80 rounded-xl border border-amber-500/40 bg-slate-900/95 p-3 shadow-2xl backdrop-blur">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
            Dev Release Packages
          </span>
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-200 border border-amber-500/30">
            v{activeVersion}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setHidden(true)}
          className="text-xs text-slate-400 hover:text-white"
          aria-label="Hide release downloads"
        >
          ✕
        </button>
      </div>
      <div className="mb-2 flex items-center justify-between text-[10px] text-slate-400">
        <span>Release {releaseInfo.releaseDate}</span>
        {releaseInfo.archivedVersions.length > 1 && (
          <select
            aria-label="Select release version"
            value={activeVersion}
            onChange={(e) => setSelectedVersion(e.target.value)}
            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-200"
          >
            {releaseInfo.archivedVersions.map((ver) => (
              <option key={ver} value={ver}>
                v{ver}{ver === releaseInfo.version ? ' (latest)' : ' (rollback)'}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          disabled={Boolean(downloading)}
          onClick={() => handleDownload(cpanelFile)}
          className="w-full rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-60 px-3 py-1.5 text-left text-xs font-semibold text-slate-950 transition"
        >
          {downloading === cpanelFile
            ? 'Downloading...'
            : `Download ${cpanelFile}${isLatest ? formatSize(releaseInfo.packages.cpanel.sizeBytes) : ''}`}
        </button>
        <button
          type="button"
          disabled={Boolean(downloading)}
          onClick={() => handleDownload(devFile)}
          className="w-full rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 px-3 py-1.5 text-left text-xs font-medium text-slate-200 transition"
        >
          {downloading === devFile
            ? 'Downloading...'
            : `Download ${devFile}${isLatest ? formatSize(releaseInfo.packages.development.sizeBytes) : ''}`}
        </button>
        <button
          type="button"
          disabled={Boolean(downloading)}
          onClick={() => handleDownload(sqlFile)}
          className="w-full rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 disabled:opacity-60 px-3 py-1.5 text-left text-xs font-medium text-slate-200 transition"
        >
          {downloading === sqlFile
            ? 'Downloading...'
            : `Download ${sqlFile}${isLatest ? formatSize(releaseInfo.packages.migrations.sizeBytes) : ''}`}
        </button>
        <div className="pt-1 border-t border-slate-800 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-amber-300/90">
          <a href={`/download/${cpanelFile}`} download className="underline hover:text-amber-200">
            Direct cPanel ZIP
          </a>
          <a href={`/download/${devFile}`} download className="underline hover:text-amber-200">
            Direct Dev ZIP
          </a>
          <a href={`/download/${sqlFile}`} download className="underline hover:text-amber-200">
            Direct SQL ZIP
          </a>
        </div>
      </div>
      {statusMsg && <p className="mt-2 text-[11px] text-slate-300 leading-snug">{statusMsg}</p>}
    </div>
  );
}
