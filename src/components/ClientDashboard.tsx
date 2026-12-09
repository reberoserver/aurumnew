import React, { useState, useEffect } from 'react';
import {
  User,
  ExternalClient,
  ClientFundingAccount,
  ClientDeposit,
  ClientFundingTransaction,
  ClientFundingReconciliation,
} from '../types.ts';
import { api } from '../api.ts';
import {
  Building2,
  Wallet,
  CreditCard,
  History,
  ShieldCheck,
  CheckCircle2,
  Clock,
  RefreshCw,
  ArrowUpRight,
  Lock,
  Save,
  FileText,
  Gift,
  Globe,
} from 'lucide-react';
import { ClientTasksSection } from './ClientTasksSection.tsx';
import { ReferralDashboardSection } from './ReferralDashboardSection.tsx';
import { ClientAnalyticsSection } from './analytics/ClientAnalyticsSection.tsx';
import {
  MARKET_CONFIG,
  SupportedLanguage,
  centsToDollarsNumber,
  dollarsToCents,
  isOperationalCurrency,
} from '../config/market.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';

interface ClientDashboardProps {
  user: User;
  initialClient?: ExternalClient | null;
  initialFundingAccount?: ClientFundingAccount | null;
  pesapalEnabled?: boolean;
  onRefreshUser: () => void;
}

export const ClientDashboard: React.FC<ClientDashboardProps> = ({
  user,
  initialClient,
  initialFundingAccount,
  pesapalEnabled = false,
  onRefreshUser,
}) => {
  const { t, language, setLanguage, formatMoney, formatNumber, formatDateTime, tStatus, tTxType } = useLanguage();
  const [activeTab, setActiveTab] = useState<'OVERVIEW' | 'TASKS' | 'DEPOSIT' | 'HISTORY' | 'REFERRALS' | 'PROFILE'>('OVERVIEW');
  const [client, setClient] = useState<ExternalClient | null>(initialClient || null);
  const [fundingAccount, setFundingAccount] = useState<ClientFundingAccount | null>(initialFundingAccount || null);
  const [deposits, setDeposits] = useState<ClientDeposit[]>([]);
  const [transactions, setTransactions] = useState<ClientFundingTransaction[]>([]);
  const [reconciliation, setReconciliation] = useState<ClientFundingReconciliation | null>(null);

  const [loading, setLoading] = useState(true);
  const [analyticsRefreshKey, setAnalyticsRefreshKey] = useState(0);
  const [actionLoading, setActionLoading] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Deposit form state (USD dollars in UI -> integer USD cents for API)
  const [depositAmount, setDepositAmount] = useState<string>('100');
  const [depositIdemKey, setDepositIdemKey] = useState<string>(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `ui_${crypto.randomUUID()}`
      : `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  );

  // Profile edit state
  const [editContact, setEditContact] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editCountry, setEditCountry] = useState('');
  const [editDescription, setEditDescription] = useState('');

  useEffect(() => {
    loadClientFunding();
  }, [language]);

  const loadClientFunding = async () => {
    setLoading(true);
    try {
      const res = await api.getClientFunding();
      setClient(res.client);
      setFundingAccount(res.fundingAccount);
      setDeposits(res.deposits);
      setTransactions(res.transactions);
      setReconciliation(res.reconciliation);

      setEditContact(res.client.contact_person || '');
      setEditPhone(res.client.phone_number || '');
      setEditCountry(res.client.country || MARKET_CONFIG.countryNameEn);
      setEditDescription(res.client.business_description || '');
    } catch (err: any) {
      setBanner({ type: 'error', text: err.message || t('client.loading') });
    } finally {
      setLoading(false);
      setAnalyticsRefreshKey((k) => k + 1);
    }
  };

  const clientCurrency = String(
    fundingAccount?.currency || client?.funding_currency || MARKET_CONFIG.primaryCurrency
  ).toUpperCase();
  const isLegacyCurrency = !isOperationalCurrency(clientCurrency);

  const isClientApproved =
    !isLegacyCurrency &&
    client?.account_status === 'ACTIVE' &&
    client?.verification_status === 'VERIFIED';

  const handleInitiateDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pesapalEnabled) {
      setBanner({ type: 'error', text: t('client.deposit.unavailableDesc') });
      return;
    }
    if (!isClientApproved) return;
    const parsedDollars = Number(depositAmount);
    const depositCents = dollarsToCents(parsedDollars);
    if (!Number.isFinite(parsedDollars) || !Number.isSafeInteger(depositCents) || depositCents < 100 || depositCents > 50_000_000) {
      setBanner({
        type: 'error',
        text: t('client.deposit.minError', {
          currency: 'USD',
          min: formatMoney(100, 'USD'),
        }),
      });
      return;
    }

    setActionLoading(true);
    setBanner(null);
    try {
      const res = await api.initiateClientDeposit(depositCents, 'USD', depositIdemKey);
      setDepositIdemKey(
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `ui_${crypto.randomUUID()}`
          : `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      );
      if (res.redirectUrl) {
        setBanner({
          type: 'info',
          text: t('client.deposit.redirectMsg', {
            amount: formatMoney(depositCents, 'USD'),
            ref: res.transactionReference,
          }),
        });
        window.location.href = res.redirectUrl;
      } else {
        setBanner({
          type: 'info',
          text: t('client.deposit.initiatedMsg', { ref: res.transactionReference }),
        });
        await loadClientFunding();
      }
    } catch (err: any) {
      setDepositIdemKey(
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `ui_${crypto.randomUUID()}`
          : `ui_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      );
      setBanner({ type: 'error', text: err.message || t('common.error') });
    } finally {
      setActionLoading(false);
    }
  };

  const handleVerifyPendingDeposit = async (orderTrackingId: string) => {
    if (!pesapalEnabled) {
      setBanner({ type: 'error', text: t('client.deposit.unavailableDesc') });
      return;
    }
    setActionLoading(true);
    setBanner(null);
    try {
      const res = await api.verifyClientDepositStatus(orderTrackingId);
      if (res.depositCredited) {
        setBanner({
          type: 'success',
          text: t('client.deposit.creditedMsg', { id: orderTrackingId }),
        });
      } else {
        setBanner({
          type: 'info',
          text: t('client.deposit.statusMsg', { status: tStatus(res.paymentStatus || res.depositRecordStatus) }),
        });
      }
      await loadClientFunding();
      onRefreshUser();
    } catch (err: any) {
      setBanner({ type: 'error', text: err.message || t('common.error') });
    } finally {
      setActionLoading(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionLoading(true);
    setBanner(null);
    try {
      const res = await api.updateClientProfile({
        contactPerson: editContact,
        phoneNumber: editPhone,
        country: editCountry,
        businessDescription: editDescription,
      });
      setClient(res.client);
      setBanner({ type: 'success', text: t('client.profile.savedSuccess') });
      onRefreshUser();
    } catch (err: any) {
      setBanner({ type: 'error', text: err.message || t('common.error') });
    } finally {
      setActionLoading(false);
    }
  };

  const getStatusBadgeStyle = (status?: string) => {
    switch (status) {
      case 'ACTIVE':
      case 'VERIFIED':
      case 'SUCCESSFUL':
      case 'COMPLETED':
        return 'bg-emerald-950/80 text-emerald-300 border-emerald-700';
      case 'PENDING_VERIFICATION':
      case 'PENDING':
        return 'bg-amber-950/80 text-amber-300 border-amber-700';
      case 'SUSPENDED':
      case 'REJECTED':
      case 'FAILED':
      case 'REVERSED':
      case 'REFUNDED':
        return 'bg-red-950/80 text-red-300 border-red-700';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  };

  if (loading && !client) {
    return (
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12 text-center text-xs text-slate-400">
        {t('client.loading')}
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">
      {/* CLIENT HEADER */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-6 rounded-2xl bg-[#101827] border border-slate-800">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Building2 className="w-4 h-4" />
            </div>
            <h1 className="text-xl sm:text-2xl font-bold text-white font-display">
              {client?.business_name || t('nav.clientConsole')}
            </h1>
            <span className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-md border ${getStatusBadgeStyle(client?.account_status)}`}>
              {t('client.accountBadgeLabel')} {tStatus(client?.account_status || 'PENDING_VERIFICATION')}
            </span>
            <span className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-md border ${getStatusBadgeStyle(client?.verification_status)}`}>
              {t('client.verifBadgeLabel')} {tStatus(client?.verification_status || 'PENDING')}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            {t('client.idLabel')} <span className="font-mono text-slate-300">{client?.id}</span> · {t('client.contactLabel')}{' '}
            <strong className="text-white">{client?.contact_person}</strong> ({user.email}) · {t('client.currencyLabel')}{' '}
            <span className="font-mono text-amber-300">{clientCurrency}</span>
          </p>
        </div>

        <div className="flex items-center gap-3">
          {isClientApproved && (
            <>
              <button
                onClick={() => setActiveTab('TASKS')}
                className="px-4 py-2 text-xs font-bold text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl transition-all flex items-center gap-1.5"
              >
                <FileText className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('client.manageTasksBtn')}</span>
              </button>
              {pesapalEnabled && (
                <button
                  onClick={() => setActiveTab('DEPOSIT')}
                  className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-1.5"
                >
                  <CreditCard className="w-3.5 h-3.5" />
                  <span>{t('client.depositPrepaidBtn')}</span>
                </button>
              )}
            </>
          )}
          <button
            onClick={loadClientFunding}
            className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl transition-colors"
            title={t('common.refresh')}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* LEGACY CURRENCY & VERIFICATION GATE NOTICES */}
      {isLegacyCurrency && (
        <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-700/70 text-xs text-amber-200 flex items-start gap-3">
          <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-semibold text-amber-300">
              {t('wallet.legacyReadOnlyShort', { currency: clientCurrency })}
            </div>
            <p className="text-amber-200/80 leading-relaxed">
              {t('wallet.legacyReadOnlyNotice', { currency: clientCurrency })}
            </p>
          </div>
        </div>
      )}

      {!isLegacyCurrency && !isClientApproved && (
        <div className="p-4 rounded-xl bg-amber-950/40 border border-amber-700/70 text-xs text-amber-200 flex items-start gap-3">
          <Clock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-semibold text-amber-300">
              {client?.account_status === 'SUSPENDED'
                ? t('client.gate.suspendedTitle')
                : client?.account_status === 'REJECTED'
                ? t('client.gate.rejectedTitle')
                : t('client.gate.pendingTitle')}
            </div>
            <p className="text-amber-200/80 leading-relaxed">
              {client?.account_status === 'SUSPENDED'
                ? t('client.gate.suspendedDesc')
                : client?.account_status === 'REJECTED'
                ? t('client.gate.rejectedDesc', { notes: client.verification_notes || MARKET_CONFIG.complianceEmail })
                : t('client.gate.pendingDesc')}
            </p>
          </div>
        </div>
      )}

      {banner && (
        <div
          className={`p-4 rounded-xl text-xs flex items-center justify-between gap-3 border ${
            banner.type === 'success'
              ? 'bg-emerald-950/70 border-emerald-700 text-emerald-200'
              : banner.type === 'error'
              ? 'bg-red-950/70 border-red-700 text-red-200'
              : 'bg-amber-950/70 border-amber-700 text-amber-200'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="text-xs opacity-75 hover:opacity-100 font-bold">
            ✕
          </button>
        </div>
      )}

      {/* CLIENT PORTAL TABS */}
      <div className="flex items-center gap-2 border-b border-slate-800 text-xs overflow-x-auto pb-1">
        <button
          onClick={() => setActiveTab('OVERVIEW')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'OVERVIEW' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Wallet className="w-3.5 h-3.5" />
          <span>{t('client.tab.OVERVIEW')}</span>
        </button>
        <button
          onClick={() => setActiveTab('TASKS')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'TASKS' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <FileText className="w-3.5 h-3.5" />
          <span>{t('client.tab.TASKS')}</span>
        </button>
        <button
          onClick={() => setActiveTab('DEPOSIT')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'DEPOSIT' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <CreditCard className="w-3.5 h-3.5" />
          <span>{t('client.tab.DEPOSITS')}</span>
        </button>
        <button
          onClick={() => setActiveTab('HISTORY')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'HISTORY' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <History className="w-3.5 h-3.5" />
          <span>{t('client.tab.LEDGER')}</span>
        </button>
        <button
          onClick={() => setActiveTab('REFERRALS')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'REFERRALS' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Gift className="w-3.5 h-3.5" />
          <span>{t('client.tab.REFERRALS')}</span>
        </button>
        <button
          onClick={() => setActiveTab('PROFILE')}
          className={`px-4 py-2.5 font-semibold rounded-lg transition-colors whitespace-nowrap flex items-center gap-1.5 ${
            activeTab === 'PROFILE' ? 'bg-slate-800 text-amber-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Building2 className="w-3.5 h-3.5" />
          <span>{t('client.tab.PROFILE_STATUS')}</span>
        </button>
      </div>

      {/* TAB 1: FUNDING ACCOUNT OVERVIEW */}
      {activeTab === 'OVERVIEW' && (
        <div className="space-y-8">
          <ClientAnalyticsSection refreshTrigger={analyticsRefreshKey} />

          {/* Ledger Integrity & Recent Activity */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-amber-400" />
                  <span>{t('client.integrity.title')}</span>
                </h3>
                {reconciliation?.isBalanced ? (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800">
                    {t('client.integrity.reconciled')}
                  </span>
                ) : (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-red-950 text-red-300 border border-red-800">
                    {t('client.integrity.checkReq')}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                {t('client.integrity.desc', { currency: clientCurrency })}
              </p>
              <div className="text-[11px] font-mono text-slate-400 space-y-1">
                <div>{t('client.integrity.accountId', { id: fundingAccount?.id || '—' })}</div>
                <div>{t('client.integrity.discrepancies', { count: formatNumber(reconciliation?.discrepancies?.length || 0) })}</div>
              </div>
            </div>

            <div className="lg:col-span-2 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-white font-display">{t('client.recentLedger.title')}</h3>
                <button
                  onClick={() => setActiveTab('HISTORY')}
                  className="text-xs text-amber-400 hover:text-amber-300 font-semibold"
                >
                  {t('client.recentLedger.viewFull')}
                </button>
              </div>
              {transactions.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  {t('client.ledgerEmpty')}
                </div>
              ) : (
                <div className="space-y-2">
                  {transactions.slice(0, 5).map((tx) => (
                    <div
                      key={tx.id}
                      className="p-3 rounded-xl bg-slate-900/60 border border-slate-800/80 flex items-center justify-between text-xs"
                    >
                      <div>
                        <div className="font-semibold text-white">{tTxType(tx.transaction_type)}</div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          {tx.transaction_reference} · {formatDateTime(tx.created_at)}
                        </div>
                      </div>
                      <div className="text-right font-mono">
                        <div className={`font-bold ${tx.amount >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                          {tx.amount >= 0 ? '+' : ''}
                          {formatMoney(Number(tx.amount), tx.currency || clientCurrency)}
                        </div>
                        <div className="text-[10px] text-slate-400">
                          {t('client.recentLedger.balLabel')} {formatMoney(Number(tx.balance_after), tx.currency || clientCurrency)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB: TASKS & BUDGETS (PHASE 2) */}
      {activeTab === 'TASKS' && client && (
        <ClientTasksSection
          client={client}
          fundingAccount={fundingAccount}
          isClientApproved={isClientApproved}
          onFundingUpdated={async () => {
            await loadClientFunding();
            onRefreshUser();
          }}
          onGoToDeposit={() => setActiveTab('DEPOSIT')}
          onBanner={setBanner}
        />
      )}

      {/* TAB 2: DEPOSIT FUNDS (PESAPAL) */}
      {activeTab === 'DEPOSIT' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-white font-display">{t('client.deposit.title')}</h2>
              <p className="text-xs text-slate-400">
                {t('client.depositSectionSubtitle')}
              </p>
            </div>

            {!isClientApproved ? (
              <div className="p-5 rounded-xl bg-slate-900/80 border border-slate-700 text-xs text-slate-300 flex items-start gap-3">
                <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  {t('client.deposit.lockedNotice')}
                </div>
              </div>
            ) : !pesapalEnabled ? (
              <div className="p-5 rounded-xl bg-amber-950/30 border border-amber-800/60 text-xs text-amber-200 flex items-start gap-3">
                <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-semibold text-amber-300">{t('client.deposit.unavailableTitle')}</div>
                  <p className="text-amber-200/80 leading-relaxed">{t('client.deposit.unavailableDesc')}</p>
                </div>
              </div>
            ) : (
              <form onSubmit={handleInitiateDeposit} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    {t('client.deposit.amountInteger', { currency: 'USD ($)' })}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={500000}
                    step="0.01"
                    required
                    value={depositAmount}
                    onChange={(e) => setDepositAmount(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-sm font-mono text-white focus:outline-none focus:border-amber-400"
                  />
                  <div className="flex flex-wrap gap-2 mt-2.5">
                    {[2500, 10000, 50000, 100000].map((presetCents) => (
                      <button
                        key={presetCents}
                        type="button"
                        onClick={() => setDepositAmount(String(centsToDollarsNumber(presetCents)))}
                        className="px-2.5 py-1 text-[11px] font-mono bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg border border-slate-700 transition-colors"
                      >
                        {formatMoney(presetCents, 'USD')}
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={actionLoading}
                  className="w-full py-3 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <span>{actionLoading ? t('client.deposit.preparing') : t('client.deposit.proceed')}</span>
                  <ArrowUpRight className="w-4 h-4" />
                </button>
              </form>
            )}
          </div>

          <div className="lg:col-span-7 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white font-display">{t('client.deposit.ordersTitle')}</h3>
              <span className="text-xs text-slate-400 font-mono">
                {t('client.deposit.countLabel', { count: formatNumber(deposits.length) })}
              </span>
            </div>

            {deposits.length === 0 ? (
              <div className="py-12 text-center text-xs text-slate-400">
                {t('client.depositsEmpty')}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                      <th className="py-2">{t('client.table.ref')}</th>
                      <th className="py-2 text-right">{t('client.table.amount')}</th>
                      <th className="py-2">{t('client.table.status')}</th>
                      <th className="py-2">{t('client.deposit.thTracking')}</th>
                      <th className="py-2 text-right">{t('common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                    {deposits.map((d) => (
                      <tr key={d.id} className="hover:bg-slate-900/40">
                        <td className="py-3 text-white">{d.transaction_reference}</td>
                        <td className="py-3 text-right font-bold text-amber-300">
                          {formatMoney(Number(d.amount), d.currency)}
                        </td>
                        <td className="py-3 font-sans">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${getStatusBadgeStyle(d.status)}`}>
                            {tStatus(d.status)}
                          </span>
                        </td>
                        <td className="py-3 text-slate-400">{d.provider_reference || '—'}</td>
                        <td className="py-3 text-right font-sans">
                          {d.status === 'PENDING' && d.provider_reference ? (
                            pesapalEnabled ? (
                              <button
                                onClick={() => handleVerifyPendingDeposit(d.provider_reference!)}
                                disabled={actionLoading}
                                className="px-2.5 py-1 text-[11px] font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 rounded-lg"
                              >
                                {t('client.verifyDepositBtn')}
                              </button>
                            ) : (
                              <span className="text-slate-400 text-[11px]">
                                {t('client.deposit.verifyUnavailable')}
                              </span>
                            )
                          ) : d.status === 'SUCCESSFUL' ? (
                            <span className="text-emerald-400 inline-flex items-center gap-1 text-[11px]">
                              <CheckCircle2 className="w-3.5 h-3.5" /> {t('client.deposit.verifiedTag')}
                            </span>
                          ) : (
                            <span className="text-red-400 text-[11px]">{d.failure_reason || tStatus(d.status)}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: FUNDING TRANSACTION HISTORY */}
      {activeTab === 'HISTORY' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold text-white font-display">{t('client.ledgerTitle')}</h2>
              <p className="text-xs text-slate-400">
                {t('client.ledger.subtitle')}
              </p>
            </div>
            <span className="text-xs font-mono text-amber-400">
              {t('client.ledger.entriesCount', { count: formatNumber(transactions.length) })}
            </span>
          </div>

          {transactions.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">{t('client.ledgerEmpty')}</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                    <th className="py-2.5">{t('client.table.date')}</th>
                    <th className="py-2.5">{t('client.table.ref')}</th>
                    <th className="py-2.5">{t('client.table.type')}</th>
                    <th className="py-2.5 text-right">{t('client.table.amount')}</th>
                    <th className="py-2.5 text-right">{t('client.ledger.thBeforeAfter')}</th>
                    <th className="py-2.5">{t('client.table.status')}</th>
                    <th className="py-2.5">{t('client.ledger.thNotes')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                  {transactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-slate-900/40">
                      <td className="py-3 text-slate-400">{formatDateTime(tx.created_at)}</td>
                      <td className="py-3 text-white">{tx.transaction_reference}</td>
                      <td className="py-3 font-sans font-semibold text-amber-300">{tTxType(tx.transaction_type)}</td>
                      <td className="py-3 text-right font-bold text-white">
                        {formatMoney(Number(tx.amount), tx.currency)}
                      </td>
                      <td className="py-3 text-right text-slate-300">
                        {formatMoney(Number(tx.balance_before), tx.currency || clientCurrency)} →{' '}
                        {formatMoney(Number(tx.balance_after), tx.currency || clientCurrency)}
                      </td>
                      <td className="py-3 font-sans">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${getStatusBadgeStyle(tx.status)}`}>
                          {tStatus(tx.status)}
                        </span>
                      </td>
                      <td className="py-3 font-sans text-slate-400 max-w-xs truncate">
                        {tx.reason || tx.provider_reference || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: PROFILE & VERIFICATION STATUS */}
      {activeTab === 'PROFILE' && client && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <h2 className="text-base font-bold text-white font-display">{t('client.profile.verifRecordTitle')}</h2>
            <div className="space-y-3 text-xs">
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex justify-between">
                <span className="text-slate-400">{t('client.profile.businessName')}</span>
                <span className="font-semibold text-white">{client.business_name}</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex justify-between">
                <span className="text-slate-400">{t('client.profile.email')}</span>
                <span className="font-mono text-white">{client.email}</span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex justify-between">
                <span className="text-slate-400">{t('client.profile.accountStatus')}</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${getStatusBadgeStyle(client.account_status)}`}>
                  {tStatus(client.account_status)}
                </span>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex justify-between">
                <span className="text-slate-400">{t('client.profile.verifStatus')}</span>
                <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${getStatusBadgeStyle(client.verification_status)}`}>
                  {tStatus(client.verification_status)}
                </span>
              </div>
              {client.verification_notes && (
                <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
                  <div className="text-slate-400 text-[11px]">{t('client.profile.reviewNotes')}</div>
                  <div className="text-slate-200">{client.verification_notes}</div>
                </div>
              )}
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1.5">
                <label htmlFor="client-pref-lang" className="text-slate-400 text-[11px] flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-amber-400" />
                  <span>{t('client.profile.languageLabel')}</span>
                </label>
                <select
                  id="client-pref-lang"
                  value={language}
                  onChange={(e) => {
                    const nextLang = e.target.value as SupportedLanguage;
                    setLanguage(nextLang);
                    setBanner({ type: 'success', text: t('client.profile.languageSaved') });
                  }}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                >
                  <option value="fr">Français (FR)</option>
                  <option value="ln">Lingála (LN)</option>
                  <option value="en">English (EN)</option>
                </select>
              </div>
            </div>
          </div>

          <div className="lg:col-span-7 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <h2 className="text-base font-bold text-white font-display">{t('client.profile.editTitle')}</h2>
            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('client.profile.contactPerson')}</label>
                  <input
                    type="text"
                    required
                    value={editContact}
                    onChange={(e) => setEditContact(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('client.profile.phone')}</label>
                  <input
                    type="text"
                    required
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('client.profile.country')}</label>
                <input
                  type="text"
                  required
                  value={editCountry}
                  onChange={(e) => setEditCountry(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('client.profile.description')}</label>
                <textarea
                  rows={3}
                  required
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>
              <button
                type="submit"
                disabled={actionLoading}
                className="px-5 py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{actionLoading ? t('common.saving') : t('client.profile.saveBtn')}</span>
              </button>
            </form>
          </div>
        </div>
      )}

      {activeTab === 'REFERRALS' && (
        <ReferralDashboardSection onBanner={setBanner} />
      )}
    </div>
  );
};
