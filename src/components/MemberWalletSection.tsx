import React, { useState, useEffect, useRef } from 'react';
import {
  Wallet,
  WalletTransaction,
  WalletBalanceSummary,
  WalletWithdrawalRequest,
  WalletWithdrawalEligibility,
  WalletDepositRequest,
  MemberDepositMethod,
  WalletStatementPreview,
  MembershipPayment,
} from '../types.ts';
import { api } from '../api.ts';
import {
  Search,
  Download,
  FileText,
  ArrowUpRight,
  ArrowDownRight,
  Clock,
  Lock,
  CheckCircle2,
  AlertTriangle,
  Eye,
  X,
  RefreshCw,
  Send,
  Upload,
  PlusCircle,
} from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  MARKET_CONFIG,
  centsToDollarsNumber,
  dollarsToCents,
  getPhonePlaceholder,
  isOperationalCurrency,
} from '../config/market.ts';

interface MemberWalletSectionProps {
  wallet: Wallet | null;
  summary?: WalletBalanceSummary;
  membershipPayments: MembershipPayment[];
  withdrawalRequests?: WalletWithdrawalRequest[];
  depositRequests?: WalletDepositRequest[];
  withdrawalEligibility?: WalletWithdrawalEligibility;
  onRefreshParent: () => void;
}

export const MemberWalletSection: React.FC<MemberWalletSectionProps> = ({
  wallet,
  summary,
  membershipPayments,
  withdrawalRequests: initialWithdrawals = [],
  depositRequests: initialDeposits = [],
  withdrawalEligibility,
  onRefreshParent,
}) => {
  const { t, language, formatMoney, formatNumber, formatDate, formatDateTime, tStatus, tTxType } = useLanguage();
  const walletCurrency = String(wallet?.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
  const isOperationalWallet = isOperationalCurrency(walletCurrency);
  const minWithdrawalUsdCents =
    withdrawalEligibility?.minimumWithdrawalUsdCents ??
    withdrawalEligibility?.minimumWithdrawalAmount ??
    MARKET_CONFIG.minimumPayoutUsdCents;
  const minWithdrawalDollars = centsToDollarsNumber(minWithdrawalUsdCents);
  const [subView, setSubView] = useState<'TRANSACTIONS' | 'DEPOSITS' | 'WITHDRAWALS' | 'STATEMENTS' | 'MEMBERSHIPS'>('TRANSACTIONS');

  // Filter & pagination state for transactions
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [loadingTx, setLoadingTx] = useState(false);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalRows, setTotalRows] = useState(0);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('ALL');
  const [direction, setDirection] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Transaction detail modal
  const [selectedTx, setSelectedTx] = useState<WalletTransaction | null>(null);

  // Statements
  const [stmtPeriod, setStmtPeriod] = useState<string>('LAST_30_DAYS');
  const [stmtStart, setStmtStart] = useState('');
  const [stmtEnd, setStmtEnd] = useState('');
  const [stmtPreview, setStmtPreview] = useState<WalletStatementPreview | null>(null);
  const [stmtLoading, setStmtLoading] = useState(false);
  const [downloadingFormat, setDownloadingFormat] = useState<'pdf' | 'csv' | null>(null);

  // Withdrawals
  const [withdrawals, setWithdrawals] = useState<WalletWithdrawalRequest[]>(initialWithdrawals);
  const [wdrAmount, setWdrAmount] = useState<string>('');
  const [wdrPhone, setWdrPhone] = useState<string>(withdrawalEligibility?.payoutPhone || '');
  const [wdrSubmitting, setWdrSubmitting] = useState(false);

  // Manual Deposits
  const [deposits, setDeposits] = useState<WalletDepositRequest[]>(initialDeposits);
  const [depMethod, setDepMethod] = useState<MemberDepositMethod>('BANK_TRANSFER_USD');
  const [depAmount, setDepAmount] = useState<string>('');
  const [depRef, setDepRef] = useState<string>('');
  const [depNotes, setDepNotes] = useState<string>('');
  const [depFile, setDepFile] = useState<{ name: string; mimeType: string; base64: string } | null>(null);
  const [depSubmitting, setDepSubmitting] = useState(false);
  const [evidencePreview, setEvidencePreview] = useState<{
    title: string;
    objectUrl: string;
    mimeType: string;
  } | null>(null);
  const activeEvidenceObjectUrlRef = useRef<string | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);

  const revokeActiveEvidenceUrl = () => {
    if (activeEvidenceObjectUrlRef.current) {
      URL.revokeObjectURL(activeEvidenceObjectUrlRef.current);
      activeEvidenceObjectUrlRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      revokeActiveEvidenceUrl();
    };
  }, []);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setWithdrawals(initialWithdrawals);
  }, [initialWithdrawals]);

  useEffect(() => {
    setDeposits(initialDeposits);
  }, [initialDeposits]);

  useEffect(() => {
    if (withdrawalEligibility?.payoutPhone && !wdrPhone) {
      setWdrPhone(withdrawalEligibility.payoutPhone);
    }
  }, [withdrawalEligibility?.payoutPhone]);

  const loadTransactions = async (targetPage = page) => {
    setLoadingTx(true);
    try {
      const res = await api.getTransactions({
        page: targetPage,
        pageSize: 12,
        search: search.trim() || undefined,
        category,
        direction,
        status: statusFilter,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      });
      setTransactions(res.transactions || []);
      if (res.pagination) {
        setPage(res.pagination.page);
        setTotalPages(res.pagination.totalPages);
        setTotalRows(res.pagination.total);
      }
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setLoadingTx(false);
    }
  };

  useEffect(() => {
    loadTransactions(1);
  }, [category, direction, statusFilter, fromDate, toDate, language]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    loadTransactions(1);
  };

  const handleLoadStatementPreview = async () => {
    setStmtLoading(true);
    setFeedback(null);
    try {
      const res = await api.getWalletStatementPreview({
        period: stmtPeriod,
        startDate: stmtPeriod === 'CUSTOM' ? stmtStart : undefined,
        endDate: stmtPeriod === 'CUSTOM' ? stmtEnd : undefined,
      });
      setStmtPreview(res.statement);
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setStmtLoading(false);
    }
  };

  useEffect(() => {
    if (subView === 'STATEMENTS' && (stmtPeriod !== 'CUSTOM' || (stmtStart && stmtEnd))) {
      handleLoadStatementPreview();
    }
  }, [subView, stmtPeriod, language]);

  const handleDownloadStatement = async (format: 'pdf' | 'csv') => {
    setDownloadingFormat(format);
    setFeedback(null);
    try {
      await api.downloadWalletStatement({
        period: stmtPeriod,
        format,
        startDate: stmtPeriod === 'CUSTOM' ? stmtStart : undefined,
        endDate: stmtPeriod === 'CUSTOM' ? stmtEnd : undefined,
      });
      setFeedback({ type: 'success', text: t('wallet.stmtDownloaded', { format: format.toUpperCase() }) });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setDownloadingFormat(null);
    }
  };

  const handleRequestWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (!isOperationalWallet) {
      setFeedback({ type: 'error', text: t('wallet.legacyReadOnlyShort', { currency: walletCurrency }) });
      return;
    }
    const parsedDollars = Number(wdrAmount);
    const amountCents = dollarsToCents(parsedDollars);
    if (!Number.isFinite(parsedDollars) || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
      setFeedback({ type: 'error', text: t('wallet.errorIntegerAmount', { currency: 'USD' }) });
      return;
    }
    setWdrSubmitting(true);
    try {
      const res = await api.requestWithdrawal({
        amount: amountCents,
        destinationPhone: wdrPhone.trim() || undefined,
      });
      setFeedback({ type: 'success', text: res.message });
      setWdrAmount('');
      const wRes = await api.getMyWithdrawals();
      setWithdrawals(wRes.withdrawals || []);
      onRefreshParent();
      loadTransactions(1);
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setWdrSubmitting(false);
    }
  };

  const handleCancelWithdrawal = async (id: string) => {
    setFeedback(null);
    try {
      const res = await api.cancelWithdrawal(id);
      setFeedback({ type: 'success', text: res.message });
      const wRes = await api.getMyWithdrawals();
      setWithdrawals(wRes.withdrawals || []);
      onRefreshParent();
      loadTransactions(1);
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    }
  };

  const handleDepositFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setDepFile(null);
      return;
    }
    const allowedTypes = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
    if (!allowedTypes.includes(file.type)) {
      setFeedback({ type: 'error', text: t('wallet.deposit.errorFileType') });
      e.target.value = '';
      setDepFile(null);
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      setFeedback({ type: 'error', text: t('wallet.deposit.errorFileSize') });
      e.target.value = '';
      setDepFile(null);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      setDepFile({
        name: file.name,
        mimeType: file.type,
        base64: result,
      });
    };
    reader.readAsDataURL(file);
  };

  const handleRequestDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (!isOperationalWallet) {
      setFeedback({ type: 'error', text: t('wallet.legacyReadOnlyShort', { currency: walletCurrency }) });
      return;
    }
    const parsedDollars = Number(depAmount);
    const amountCents = dollarsToCents(parsedDollars);
    if (!Number.isFinite(parsedDollars) || !Number.isSafeInteger(amountCents) || amountCents < 100) {
      setFeedback({ type: 'error', text: t('wallet.deposit.errorAmount') });
      return;
    }
    if (depRef.trim().length < 4) {
      setFeedback({ type: 'error', text: t('wallet.deposit.errorReference') });
      return;
    }
    const evidenceRequired = depMethod !== 'CASH_OFFICE_USD';
    if (evidenceRequired && !depFile) {
      setFeedback({ type: 'error', text: t('wallet.deposit.errorEvidenceRequired') });
      return;
    }
    setDepSubmitting(true);
    try {
      const res = await api.requestMemberDeposit({
        amount: amountCents,
        paymentMethod: depMethod,
        externalReference: depRef.trim(),
        evidenceBase64: depFile?.base64,
        evidenceFileName: depFile?.name,
        evidenceMimeType: depFile?.mimeType,
        notes: depNotes.trim() || undefined,
      });
      setFeedback({
        type: 'success',
        text: t('wallet.deposit.submittedBanner', { ref: res.deposit.request_reference }),
      });
      setDepAmount('');
      setDepRef('');
      setDepNotes('');
      setDepFile(null);
      const dRes = await api.getMyDeposits();
      setDeposits(dRes.deposits || []);
      onRefreshParent();
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setDepSubmitting(false);
    }
  };

  const handleOpenEvidence = async (dep: WalletDepositRequest) => {
    setEvidenceLoading(true);
    setFeedback(null);
    try {
      const loaded = await api.fetchDepositEvidenceObjectUrl(dep.id, false);
      revokeActiveEvidenceUrl();
      activeEvidenceObjectUrlRef.current = loaded.objectUrl;
      setEvidencePreview({
        title: t('wallet.deposit.evidenceModalTitle', { ref: dep.request_reference }),
        objectUrl: loaded.objectUrl,
        mimeType: loaded.mimeType,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setEvidenceLoading(false);
    }
  };

  const closeEvidenceModal = () => {
    revokeActiveEvidenceUrl();
    setEvidencePreview(null);
  };

  const isFrozen = String(wallet?.status || summary?.walletStatus || 'ACTIVE').toUpperCase() === 'FROZEN';

  return (
    <div className="space-y-6">
      {isFrozen && (
        <div className="p-4 rounded-xl bg-red-950/60 border border-red-800 text-red-200 flex items-start gap-3 text-xs">
          <Lock className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <div>
            <div className="font-bold text-red-300">{t('wallet.frozenAlertTitle')}</div>
            <p className="mt-0.5 text-red-200/90">
              {t('wallet.frozenBannerDesc', { reason: wallet?.freeze_reason || t('wallet.frozenDefaultReason') })}
            </p>
          </div>
        </div>
      )}

      {feedback && (
        <div
          className={`p-3.5 rounded-xl text-xs flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-emerald-950/60 border border-emerald-800 text-emerald-200'
              : 'bg-red-950/60 border border-red-800 text-red-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button onClick={() => setFeedback(null)} className="font-bold opacity-80 hover:opacity-100">✕</button>
        </div>
      )}

      {/* 1. COMPLETE AUTHORITATIVE BALANCE SUMMARY */}
      <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-white font-display">
              {t('wallet.summaryTitle', { currency: walletCurrency })}
            </h2>
            <p className="text-xs text-slate-400">
              {t('wallet.summarySubtitle', { currency: walletCurrency })}
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs font-mono">
            <span className="text-slate-400">{t('wallet.walletLabel')}</span>
            <span className="text-amber-300 font-bold">{wallet?.id || 'N/A'}</span>
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                isFrozen
                  ? 'bg-red-500/20 text-red-300 border-red-500/40'
                  : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
              }`}
            >
              {tStatus(isFrozen ? 'FROZEN' : 'ACTIVE')}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.available')}</div>
            <div className="text-base font-extrabold text-amber-300 font-mono tabular-nums">
              {formatMoney(summary?.availableBalance ?? wallet?.available_balance ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.promo')}</div>
            <div className="text-base font-extrabold text-purple-300 font-mono tabular-nums">
              {formatMoney(summary?.promotionalBalance ?? wallet?.promotional_balance ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.pending')}</div>
            <div className="text-base font-bold text-slate-200 font-mono tabular-nums">
              {formatMoney(summary?.pendingEarnings ?? wallet?.pending_balance ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.approved')}</div>
            <div className="text-base font-bold text-emerald-400 font-mono tabular-nums">
              {formatMoney(summary?.approvedEarnings ?? wallet?.approved_balance ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.reserved')}</div>
            <div className="text-base font-bold text-sky-400 font-mono tabular-nums">
              {formatMoney(summary?.reservedWithdrawalAmount ?? wallet?.reserved_payout_balance ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.totalEarned')}</div>
            <div className="text-sm font-bold text-white font-mono tabular-nums">
              {formatMoney(summary?.totalEarningsToDate ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.totalWithdrawn')}</div>
            <div className="text-sm font-bold text-slate-200 font-mono tabular-nums">
              {formatMoney(summary?.totalWithdrawalsToDate ?? wallet?.total_paid_earnings ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.memberships')}</div>
            <div className="text-sm font-bold text-slate-300 font-mono tabular-nums">
              {formatMoney(summary?.totalMembershipPayments ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.referrals')}</div>
            <div className="text-sm font-bold text-emerald-300 font-mono tabular-nums">
              {formatMoney(summary?.totalReferralCommissions ?? 0, walletCurrency)}
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
            <div className="text-[11px] text-slate-400">{t('wallet.card.refundsAdj')}</div>
            <div className="text-sm font-bold text-amber-200 font-mono tabular-nums">
              {(summary?.totalRefundsAndAdjustments ?? 0) >= 0 ? '+' : ''}
              {formatMoney(summary?.totalRefundsAndAdjustments ?? 0, walletCurrency)}
            </div>
          </div>
        </div>
      </div>

      {/* 2. WALLET SUB-NAVIGATION */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            ['TRANSACTIONS', t('wallet.subTab.TRANSACTIONS')],
            ['DEPOSITS', t('wallet.subTab.DEPOSITS')],
            ['WITHDRAWALS', t('wallet.subTab.WITHDRAWALS')],
            ['STATEMENTS', t('wallet.subTab.STATEMENTS')],
            ['MEMBERSHIPS', t('wallet.subTab.MEMBERSHIPS')],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            onClick={() => setSubView(key)}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors ${
              subView === key
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* SUBVIEW A: FILTERABLE, SEARCHABLE, PAGINATED TRANSACTION HISTORY */}
      {subView === 'TRANSACTIONS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display">{t('wallet.txHistoryTitle')}</h3>
              <p className="text-xs text-slate-400">
                {t('wallet.txHistoryDesc', { count: totalRows })}
              </p>
            </div>
            <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('wallet.searchPlaceholder')}
                  className="pl-8 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white focus:border-amber-500 focus:outline-none w-56"
                />
              </div>
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white"
              >
                {t('common.search')}
              </button>
            </form>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200"
            >
              <option value="ALL">{t('wallet.cat.ALL')}</option>
              <option value="TASK_REWARD">{t('wallet.cat.TASK_REWARD')}</option>
              <option value="REFERRAL_COMMISSION">{t('wallet.cat.REFERRAL_COMMISSION')}</option>
              <option value="PROMOTIONAL_CREDIT">{t('wallet.cat.PROMOTIONAL_CREDIT')}</option>
              <option value="REFUND">{t('wallet.cat.REFUND')}</option>
              <option value="PAYMENT_CORRECTION">{t('wallet.cat.PAYMENT_CORRECTION')}</option>
              <option value="EXTERNAL_FUNDING">{t('wallet.cat.EXTERNAL_FUNDING')}</option>
              <option value="MEMBER_MANUAL_DEPOSIT">{t('wallet.cat.MEMBER_MANUAL_DEPOSIT')}</option>
              <option value="WITHDRAWAL_REQUEST">{t('wallet.cat.WITHDRAWAL_REQUEST')}</option>
              <option value="WITHDRAWAL_PAYOUT">{t('wallet.cat.WITHDRAWAL_PAYOUT')}</option>
              <option value="WITHDRAWAL_SETTLEMENT">{t('wallet.cat.WITHDRAWAL_SETTLEMENT')}</option>
              <option value="WITHDRAWAL_REVERSAL">{t('wallet.cat.WITHDRAWAL_REVERSAL')}</option>
              <option value="MANUAL_DEBIT">{t('wallet.cat.MANUAL_DEBIT')}</option>
              <option value="MEMBERSHIP_PAYMENT">{t('wallet.cat.MEMBERSHIP_PAYMENT')}</option>
              <option value="COMPENSATING_REVERSAL">{t('wallet.cat.COMPENSATING_REVERSAL')}</option>
            </select>

            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200"
            >
              <option value="ALL">{t('wallet.dir.ALL')}</option>
              <option value="CREDIT">{t('wallet.dir.CREDIT')}</option>
              <option value="DEBIT">{t('wallet.dir.DEBIT')}</option>
              <option value="NEUTRAL">{t('wallet.dir.NEUTRAL')}</option>
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200"
            >
              <option value="ALL">{t('wallet.statusFilter.ALL')}</option>
              <option value="COMPLETED">{tStatus('COMPLETED')}</option>
              <option value="PENDING">{tStatus('PENDING')}</option>
              <option value="REVERSED">{tStatus('REVERSED')}</option>
              <option value="FAILED">{tStatus('FAILED')}</option>
            </select>

            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              aria-label={t('wallet.startDate')}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200"
            />

            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              aria-label={t('wallet.endDate')}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200"
            />
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2.5">{t('wallet.table.dateTime')}</th>
                  <th className="py-2.5">{t('common.reference')}</th>
                  <th className="py-2.5">{t('wallet.table.type')}</th>
                  <th className="py-2.5">{t('wallet.table.desc')}</th>
                  <th className="py-2.5 text-right">{t('wallet.table.amount')}</th>
                  <th className="py-2.5 text-right">{t('wallet.table.beforeAfter')}</th>
                  <th className="py-2.5">{t('wallet.table.status')}</th>
                  <th className="py-2.5 text-right">{t('wallet.table.details')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {loadingTx && (
                  <tr>
                    <td colSpan={8} className="py-6 text-center text-slate-400 font-sans">
                      {t('wallet.loadingTx')}
                    </td>
                  </tr>
                )}
                {!loadingTx &&
                  transactions.map((tx) => {
                    const isCredit = tx.direction === 'CREDIT' || tx.balance_after > tx.balance_before;
                    const isDebit = tx.direction === 'DEBIT' || tx.balance_after < tx.balance_before;
                    return (
                      <tr key={tx.id} className="hover:bg-slate-900/40">
                        <td className="py-3 text-slate-400 text-[11px] whitespace-nowrap">
                          {formatDateTime(tx.created_at)}
                        </td>
                        <td className="py-3 text-slate-300 text-[11px] whitespace-nowrap">
                          {tx.transaction_reference || tx.id.slice(0, 14)}
                        </td>
                        <td className="py-3 text-[10px] font-sans">
                          <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200">
                            {tx.transaction_category ? t(`wallet.cat.${tx.transaction_category}`) : tTxType(tx.transaction_type)}
                          </span>
                          {tx.is_withdrawable === 0 && (
                            <span className="ml-1 text-[9px] text-purple-300">{t('wallet.promoTag')}</span>
                          )}
                        </td>
                        <td className="py-3 text-slate-200 font-sans max-w-xs truncate">{tx.description}</td>
                        <td
                          className={`py-3 text-right font-bold whitespace-nowrap ${
                            isCredit ? 'text-emerald-400' : isDebit ? 'text-red-300' : 'text-slate-300'
                          }`}
                        >
                          <span className="inline-flex items-center gap-0.5">
                            {isCredit && <ArrowUpRight className="w-3 h-3" />}
                            {isDebit && <ArrowDownRight className="w-3 h-3" />}
                            {isCredit && tx.amount > 0 ? '+' : ''}
                            {formatMoney(Number(tx.amount), tx.currency || walletCurrency)}
                          </span>
                        </td>
                        <td className="py-3 text-right text-[11px] text-slate-400 whitespace-nowrap">
                          {formatMoney(Number(tx.balance_before), tx.currency || walletCurrency)} →{' '}
                          <span className="text-amber-300 font-semibold">
                            {formatMoney(Number(tx.balance_after), tx.currency || walletCurrency)}
                          </span>
                        </td>
                        <td className="py-3 text-[10px] font-sans">
                          <span
                            className={`px-2 py-0.5 rounded font-semibold ${
                              tx.status === 'COMPLETED'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : tx.status === 'PENDING'
                                  ? 'bg-amber-500/15 text-amber-300'
                                  : tx.status === 'REVERSED'
                                    ? 'bg-purple-500/15 text-purple-300'
                                    : 'bg-red-500/15 text-red-300'
                            }`}
                          >
                            {tStatus(tx.status || 'COMPLETED')}
                          </span>
                        </td>
                        <td className="py-3 text-right">
                          <button
                            onClick={() => setSelectedTx(tx)}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                            title={t('wallet.inspectTxTitle')}
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                {!loadingTx && transactions.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-500 font-sans">
                      {t('wallet.noTxMatch')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between pt-2 border-t border-slate-800 text-xs text-slate-400">
              <span>
                {t('wallet.pageOfTotal', { page, totalPages, total: totalRows })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  disabled={page <= 1}
                  onClick={() => loadTransactions(page - 1)}
                  className="px-3 py-1 rounded bg-slate-800 text-slate-200 disabled:opacity-40"
                >
                  {t('common.previous')}
                </button>
                <button
                  disabled={page >= totalPages}
                  onClick={() => loadTransactions(page + 1)}
                  className="px-3 py-1 rounded bg-slate-800 text-slate-200 disabled:opacity-40"
                >
                  {t('common.next')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBVIEW A2: MEMBER MANUAL USD DEPOSITS */}
      {subView === 'DEPOSITS' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
              <PlusCircle className="w-4 h-4 text-amber-400" />
              <span>{t('wallet.deposit.formTitle')}</span>
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              {t('wallet.deposit.formSubtitle')}
            </p>

            {!isOperationalWallet && (
              <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs">
                {t('wallet.legacyReadOnlyNotice', { currency: walletCurrency })}
              </div>
            )}

            {isFrozen && (
              <div className="p-3 rounded-xl bg-red-950/50 border border-red-800 text-red-200 text-xs">
                {t('wallet.deposit.frozenBlocked')}
              </div>
            )}

            <form onSubmit={handleRequestDeposit} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">{t('wallet.deposit.methodLabel')}</label>
                <select
                  value={depMethod}
                  onChange={(e) => setDepMethod(e.target.value as MemberDepositMethod)}
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                >
                  <option value="BANK_TRANSFER_USD">{t('wallet.deposit.method.BANK_TRANSFER_USD')}</option>
                  <option value="MOBILE_MONEY_USD_AGENT">{t('wallet.deposit.method.MOBILE_MONEY_USD_AGENT')}</option>
                  <option value="CARD_MANUAL_RECEIPT_USD">{t('wallet.deposit.method.CARD_MANUAL_RECEIPT_USD')}</option>
                  <option value="CASH_OFFICE_USD">{t('wallet.deposit.method.CASH_OFFICE_USD')}</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-400 mb-1">{t('wallet.deposit.amountLabel')}</label>
                <input
                  type="number"
                  min={1}
                  step="0.01"
                  value={depAmount}
                  onChange={(e) => setDepAmount(e.target.value)}
                  placeholder={t('wallet.deposit.amountPlaceholder')}
                  required
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-400 mb-1">{t('wallet.deposit.referenceLabel')}</label>
                <input
                  type="text"
                  value={depRef}
                  onChange={(e) => setDepRef(e.target.value)}
                  placeholder={t('wallet.deposit.referencePlaceholder')}
                  required
                  minLength={4}
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-400 mb-1 flex items-center justify-between">
                  <span>{t('wallet.deposit.evidenceLabel')}</span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                      depMethod !== 'CASH_OFFICE_USD'
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {depMethod !== 'CASH_OFFICE_USD'
                      ? t('wallet.deposit.evidenceRequiredTag')
                      : t('wallet.deposit.evidenceOptionalTag')}
                  </span>
                </label>
                <label className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-dashed border-slate-700 hover:border-amber-500/60 cursor-pointer text-slate-300">
                  <Upload className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span className="truncate">
                    {depFile
                      ? t('wallet.deposit.evidenceSelected', { name: depFile.name })
                      : t('wallet.deposit.evidenceHint')}
                  </span>
                  <input
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf"
                    onChange={handleDepositFileChange}
                    disabled={isFrozen || !isOperationalWallet}
                    className="hidden"
                  />
                </label>
              </div>

              <div>
                <label className="block text-slate-400 mb-1">{t('wallet.deposit.notesLabel')}</label>
                <textarea
                  rows={2}
                  value={depNotes}
                  onChange={(e) => setDepNotes(e.target.value)}
                  placeholder={t('wallet.deposit.notesPlaceholder')}
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 text-[11px] text-slate-400">
                {t('wallet.deposit.pendingRuleNotice')}
              </div>

              <button
                type="submit"
                disabled={depSubmitting || isFrozen || !isOperationalWallet}
                className="w-full py-2.5 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{depSubmitting ? t('wallet.deposit.submittingBtn') : t('wallet.deposit.submitBtn')}</span>
              </button>
            </form>
          </div>

          <div className="lg:col-span-7 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white font-display">{t('wallet.deposit.historyTitle')}</h3>
              <span className="text-xs text-slate-400 font-mono">
                {t('wallet.deposit.historyCount', { count: deposits.length })}
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                    <th className="py-2">{t('wallet.deposit.colReference')}</th>
                    <th className="py-2">{t('wallet.deposit.colMethodRef')}</th>
                    <th className="py-2 text-right">{t('wallet.table.amount')}</th>
                    <th className="py-2">{t('wallet.table.status')}</th>
                    <th className="py-2">{t('wallet.deposit.colEvidence')}</th>
                    <th className="py-2">{t('wallet.deposit.colReviewNote')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  {deposits.map((d) => {
                    const statusBadge =
                      d.status === 'APPROVED'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : d.status === 'REJECTED'
                          ? 'bg-red-500/15 text-red-300'
                          : 'bg-amber-500/15 text-amber-300';
                    return (
                      <tr key={d.id}>
                        <td className="py-2.5 text-[11px]">
                          <div className="text-amber-300 font-bold">{d.request_reference}</div>
                          <div className="text-slate-400 text-[10px]">{formatDateTime(d.created_at)}</div>
                        </td>
                        <td className="py-2.5 text-[11px] text-slate-200">
                          <div className="font-sans text-slate-300">{t(`wallet.deposit.method.${d.payment_method}`)}</div>
                          <div className="text-slate-400">{d.external_reference}</div>
                        </td>
                        <td className="py-2.5 text-right font-bold text-white whitespace-nowrap">
                          {formatMoney(Number(d.amount), d.currency || walletCurrency)}
                        </td>
                        <td className="py-2.5 text-[10px] font-sans">
                          <span className={`px-2 py-0.5 rounded font-semibold ${statusBadge}`}>
                            {tStatus(d.status)}
                          </span>
                          {d.posted_transaction_reference && (
                            <div className="text-[10px] text-emerald-300 font-mono mt-0.5">
                              {t('wallet.deposit.creditedRef', { ref: d.posted_transaction_reference })}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 text-[11px] font-sans">
                          {d.has_evidence ? (
                            <button
                              type="button"
                              onClick={() => handleOpenEvidence(d)}
                              disabled={evidenceLoading}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 text-[10px] font-semibold inline-flex items-center gap-1"
                            >
                              <Eye className="w-3 h-3" />
                              <span>{t('wallet.deposit.viewEvidenceBtn')}</span>
                            </button>
                          ) : (
                            <span className="text-slate-500 text-[10px]">{t('wallet.deposit.noEvidence')}</span>
                          )}
                        </td>
                        <td className="py-2.5 text-[11px] font-sans text-slate-300 max-w-[180px]">
                          {d.review_reason || '—'}
                        </td>
                      </tr>
                    );
                  })}
                  {deposits.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-500 font-sans">
                        {t('wallet.deposit.noDeposits')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUBVIEW B: MEMBER WITHDRAWAL REQUESTS & ELIGIBILITY */}
      {subView === 'WITHDRAWALS' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <h3 className="text-sm font-bold text-white font-display">
              {t('wallet.reqTitleCurrency', { currency: walletCurrency })}
            </h3>
            <p className="text-xs text-slate-400">
              {t('wallet.channelAuditNotice')} {t('wallet.minimumPrefix')}{' '}
              <strong className="text-amber-300">
                {formatMoney(minWithdrawalUsdCents, 'USD')}
              </strong>
              .
            </p>

            {!isOperationalWallet && (
              <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs">
                {t('wallet.legacyReadOnlyNotice', { currency: walletCurrency })}
              </div>
            )}

            {withdrawalEligibility && !withdrawalEligibility.canWithdraw && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>{t('wallet.eligibilityBlocked')}</span>
                </div>
                {withdrawalEligibility.blockingReasons.map((r, i) => (
                  <div key={i} className="text-[11px]">• {r}</div>
                ))}
              </div>
            )}

            <form onSubmit={handleRequestWithdrawal} className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">
                  {t('wallet.amountIntegerLabel', { currency: 'USD ($)' })}
                </label>
                <input
                  type="number"
                  min={minWithdrawalDollars}
                  step="0.01"
                  value={wdrAmount}
                  onChange={(e) => setWdrAmount(e.target.value)}
                  placeholder={t('wallet.amountPlaceholderUsd')}
                  required
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-400 mb-1">{t('wallet.destPhoneLabel')}</label>
                <input
                  type="text"
                  value={wdrPhone}
                  onChange={(e) => setWdrPhone(e.target.value)}
                  placeholder={getPhonePlaceholder(MARKET_CONFIG.countryCode)}
                  required
                  disabled={isFrozen || !isOperationalWallet}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                />
              </div>

              <button
                type="submit"
                disabled={wdrSubmitting || isFrozen || !isOperationalWallet}
                className="w-full py-2.5 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{wdrSubmitting ? t('wallet.submittingWithdraw') : t('wallet.submitWithdrawBtn')}</span>
              </button>
            </form>
          </div>

          <div className="lg:col-span-7 p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <h3 className="text-sm font-bold text-white font-display">{t('wallet.withdrawHistoryTitle')}</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                    <th className="py-2">{t('wallet.table.date')}</th>
                    <th className="py-2">{t('common.reference')}</th>
                    <th className="py-2">{t('wallet.table.destination')}</th>
                    <th className="py-2 text-right">{t('wallet.table.amount')}</th>
                    <th className="py-2">{t('wallet.table.status')}</th>
                    <th className="py-2 text-right">{t('wallet.table.actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono">
                  {withdrawals.map((w) => {
                    const statusClass =
                      w.status === 'PENDING'
                        ? 'bg-amber-500/15 text-amber-300'
                        : w.status === 'APPROVED'
                          ? 'bg-sky-500/15 text-sky-300'
                          : w.status === 'PROCESSING'
                            ? 'bg-indigo-500/20 text-indigo-300'
                            : w.status === 'RECONCILIATION_REQUIRED'
                              ? 'bg-purple-500/20 text-purple-300'
                              : w.status === 'COMPLETED'
                                ? 'bg-emerald-500/15 text-emerald-300'
                                : w.status === 'REVERSED'
                                  ? 'bg-purple-500/20 text-purple-300'
                                  : w.status === 'REJECTED' || w.status === 'FAILED'
                                    ? 'bg-red-500/15 text-red-300'
                                    : 'bg-slate-800 text-slate-300';
                    return (
                      <tr key={w.id}>
                        <td className="py-2.5 text-slate-400 text-[11px]">
                          {formatDate(w.created_at)}
                        </td>
                        <td className="py-2.5 text-amber-300 text-[11px]">{w.request_reference}</td>
                        <td className="py-2.5 text-slate-300 text-[11px]">{w.destination_phone}</td>
                        <td className="py-2.5 text-right font-bold text-white">
                          {formatMoney(Number(w.amount), w.currency || walletCurrency)}
                        </td>
                        <td className="py-2.5 text-[10px]">
                          <span className={`px-2 py-0.5 rounded font-sans font-semibold ${statusClass}`}>
                            {tStatus(w.status)}
                          </span>
                          {w.status === 'COMPLETED' && w.external_reference && (
                            <div className="text-[10px] text-emerald-300 font-mono mt-0.5">
                              {t('wallet.settledRef')} {w.external_reference}
                            </div>
                          )}
                          {w.status === 'REVERSED' && w.reversal_external_reference && (
                            <div className="text-[10px] text-purple-300 font-mono mt-0.5">
                              {t('wallet.reversedRef')} {w.reversal_external_reference}
                            </div>
                          )}
                          {w.reversal_reason && (
                            <div className="text-[10px] text-purple-200 font-sans mt-0.5">{w.reversal_reason}</div>
                          )}
                          {w.failure_reason && (
                            <div className="text-[10px] text-red-300 font-sans mt-0.5">{w.failure_reason}</div>
                          )}
                        </td>
                        <td className="py-2.5 text-right">
                          {w.status === 'PENDING' && (
                            <button
                              onClick={() => handleCancelWithdrawal(w.id)}
                              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-red-900/60 text-red-300 text-[10px] font-sans font-semibold"
                            >
                              {t('wallet.cancelWithdrawBtn')}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {withdrawals.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-500 font-sans">
                        {t('wallet.noWithdrawals')}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* SUBVIEW C: MEMBER STATEMENTS (PDF & CSV) */}
      {subView === 'STATEMENTS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <FileText className="w-4 h-4 text-amber-400" />
                <span>{t('wallet.statementsTitle')}</span>
              </h3>
              <p className="text-xs text-slate-400">
                {t('wallet.stmtSubtitle')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => handleDownloadStatement('pdf')}
                disabled={downloadingFormat !== null}
                className="px-3.5 py-2 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] flex items-center gap-1.5 disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{downloadingFormat === 'pdf' ? t('wallet.generatingPdf') : t('wallet.downloadPdfBtn')}</span>
              </button>
              <button
                onClick={() => handleDownloadStatement('csv')}
                disabled={downloadingFormat !== null}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 flex items-center gap-1.5 disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{downloadingFormat === 'csv' ? t('wallet.generatingCsv') : t('wallet.downloadCsvBtn')}</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-slate-400 mb-1">{t('wallet.stmtPeriodLabel')}</label>
              <select
                value={stmtPeriod}
                onChange={(e) => setStmtPeriod(e.target.value)}
                className="px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
              >
                <option value="LAST_7_DAYS">{t('wallet.statementPeriod.LAST_7_DAYS')}</option>
                <option value="LAST_30_DAYS">{t('wallet.statementPeriod.LAST_30_DAYS')}</option>
                <option value="LAST_90_DAYS">{t('wallet.statementPeriod.LAST_90_DAYS')}</option>
                <option value="CURRENT_MONTH">{t('wallet.statementPeriod.CURRENT_MONTH')}</option>
                <option value="PREVIOUS_MONTH">{t('wallet.statementPeriod.PREVIOUS_MONTH')}</option>
                <option value="CUSTOM">{t('wallet.statementPeriod.CUSTOM')}</option>
              </select>
            </div>

            {stmtPeriod === 'CUSTOM' && (
              <>
                <div>
                  <label className="block text-slate-400 mb-1">{t('wallet.startDate')}</label>
                  <input
                    type="date"
                    value={stmtStart}
                    onChange={(e) => setStmtStart(e.target.value)}
                    className="px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">{t('wallet.endDate')}</label>
                  <input
                    type="date"
                    value={stmtEnd}
                    onChange={(e) => setStmtEnd(e.target.value)}
                    className="px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
              </>
            )}

            <button
              onClick={handleLoadStatementPreview}
              disabled={stmtLoading}
              className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${stmtLoading ? 'animate-spin' : ''}`} />
              <span>{t('wallet.previewBtn')}</span>
            </button>
          </div>

          {stmtPreview && (
            <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-white">{stmtPreview.periodLabel}</span>
                <span className="font-mono text-amber-300">{stmtPreview.statementReference}</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono text-xs">
                <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800">
                  <div className="text-[10px] text-slate-400 font-sans">{t('wallet.openingBalance')}</div>
                  <div className="font-bold text-slate-200">
                    {formatMoney(stmtPreview.openingBalanceRwf, stmtPreview.currency || walletCurrency)}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800">
                  <div className="text-[10px] text-slate-400 font-sans">{t('wallet.totalCredits')}</div>
                  <div className="font-bold text-emerald-400">
                    +{formatMoney(stmtPreview.totalCreditsRwf, stmtPreview.currency || walletCurrency)}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-slate-950/60 border border-slate-800">
                  <div className="text-[10px] text-slate-400 font-sans">{t('wallet.totalDebits')}</div>
                  <div className="font-bold text-red-300">
                    -{formatMoney(stmtPreview.totalDebitsRwf, stmtPreview.currency || walletCurrency)}
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-slate-950/60 border border-amber-500/30">
                  <div className="text-[10px] text-slate-400 font-sans">{t('wallet.closingBalance')}</div>
                  <div className="font-bold text-amber-300">
                    {formatMoney(stmtPreview.closingBalanceRwf, stmtPreview.currency || walletCurrency)}
                  </div>
                </div>
              </div>
              <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>
                  {t('wallet.stmtCheckLine', {
                    count: stmtPreview.transactions.length,
                    formula: `${formatMoney(stmtPreview.openingBalanceRwf, stmtPreview.currency || walletCurrency)} + ${formatMoney(stmtPreview.totalCreditsRwf, stmtPreview.currency || walletCurrency)} − ${formatMoney(stmtPreview.totalDebitsRwf, stmtPreview.currency || walletCurrency)} = ${formatMoney(stmtPreview.closingBalanceRwf, stmtPreview.currency || walletCurrency)}`,
                  })}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBVIEW D: SEPARATE MEMBERSHIP SUBSCRIPTION PAYMENTS */}
      {subView === 'MEMBERSHIPS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-white font-display">{t('wallet.membershipHistoryTitle')}</h3>
              <p className="text-xs text-slate-400">
                {t('wallet.membershipHistoryDesc')}
              </p>
            </div>
            <div className="text-xs text-slate-400">
              {t('wallet.membershipRecords', { count: membershipPayments.length })}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2.5">{t('wallet.table.dateTime')}</th>
                  <th className="py-2.5">{t('wallet.table.plan')}</th>
                  <th className="py-2.5">{t('wallet.table.method')}</th>
                  <th className="py-2.5">{t('wallet.table.orderRef')}</th>
                  <th className="py-2.5">{t('wallet.table.status')}</th>
                  <th className="py-2.5 text-right">{t('wallet.table.amount')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {membershipPayments.map((mp) => (
                  <tr key={mp.id} className="hover:bg-slate-900/40">
                    <td className="py-3 text-slate-400 text-[11px]">
                      {formatDateTime(mp.paid_at || mp.created_at)}
                    </td>
                    <td className="py-3 text-slate-200 font-sans">
                      {mp.plan_name} ({t('wallet.daysShort', { days: mp.billing_period_days })})
                    </td>
                    <td className="py-3 text-slate-300 text-[11px]">{mp.payment_method}</td>
                    <td className="py-3 text-slate-400 text-[11px] truncate max-w-[160px]">
                      {mp.provider_reference || mp.subscription_id}
                    </td>
                    <td className="py-3 font-sans">
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                          mp.status === 'SUCCESSFUL'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : mp.status === 'FAILED'
                              ? 'bg-red-500/20 text-red-300'
                              : 'bg-amber-500/20 text-amber-300'
                        }`}
                      >
                        {tStatus(mp.status)}
                      </span>
                    </td>
                    <td className="py-3 text-right text-slate-200 font-semibold">
                      {formatMoney(Number(mp.amount), mp.currency)}
                    </td>
                  </tr>
                ))}
                {membershipPayments.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-slate-500 font-sans">
                      {t('wallet.noMembershipPayments')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TRANSACTION DETAILS MODAL */}
      {selectedTx && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-[#101827] border border-slate-700 p-6 space-y-4 text-xs shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white font-display">{t('wallet.modal.title')}</h3>
                <div className="font-mono text-[11px] text-amber-300">
                  {selectedTx.transaction_reference || selectedTx.id}
                </div>
              </div>
              <button onClick={() => setSelectedTx(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 font-mono text-[11px]">
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.txId')}</div>
                <div className="text-slate-200 break-all">{selectedTx.id}</div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.timestamp')}</div>
                <div className="text-slate-200">{formatDateTime(selectedTx.created_at)}</div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.typeCategory')}</div>
                <div className="text-slate-200 font-sans">
                  {tTxType(selectedTx.transaction_type)} ({selectedTx.transaction_category ? t(`wallet.cat.${selectedTx.transaction_category}`) : t('common.none')})
                </div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.fundingSource')}</div>
                <div className="text-slate-200">
                  {selectedTx.funding_source_type || selectedTx.reference_type}
                  {selectedTx.funding_classification ? ` / ${selectedTx.funding_classification}` : ''}
                </div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.amountDir')}</div>
                <div className="text-white font-bold">
                  {formatMoney(Number(selectedTx.amount), selectedTx.currency || walletCurrency)} ({selectedTx.direction || '—'})
                </div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.balanceTransition')}</div>
                <div className="text-amber-300 font-bold">
                  {formatMoney(Number(selectedTx.balance_before), selectedTx.currency || walletCurrency)} →{' '}
                  {formatMoney(Number(selectedTx.balance_after), selectedTx.currency || walletCurrency)}
                </div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.eligibility')}</div>
                <div className="text-slate-200 font-sans">
                  {selectedTx.is_withdrawable === 0 ? t('wallet.modal.promoBucket') : t('wallet.modal.cashBucket')}
                </div>
              </div>
              <div>
                <div className="text-slate-400 font-sans">{t('wallet.modal.externalRef')}</div>
                <div className="text-slate-200 break-all">
                  {selectedTx.external_reference || selectedTx.reference_id}
                </div>
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1">
              <div className="text-slate-400 font-semibold">{t('wallet.modal.description')}</div>
              <div className="text-slate-200">{selectedTx.description}</div>
              {selectedTx.reason && (
                <div className="text-slate-400 pt-1">
                  {t('common.reason')}: <span className="text-slate-200">{selectedTx.reason}</span>
                </div>
              )}
              {selectedTx.reversed_transaction_id && (
                <div className="text-purple-300 pt-1 font-mono">
                  {t('wallet.modal.compensates')} {selectedTx.reversed_transaction_id}
                </div>
              )}
              {selectedTx.reversed_by_reference && (
                <div className="text-amber-300 pt-1 font-mono">
                  {t('wallet.modal.reversedBy')} {selectedTx.reversed_by_reference}
                </div>
              )}
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setSelectedTx(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-semibold"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DEPOSIT EVIDENCE AUTHENTICATED PREVIEW MODAL */}
      {evidencePreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-[#101827] border border-slate-700 p-5 space-y-4 text-xs shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white font-display">{evidencePreview.title}</h3>
              <button onClick={closeEvidenceModal} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-950 border border-slate-800 overflow-hidden max-h-[70vh] flex items-center justify-center">
              {evidencePreview.mimeType.includes('pdf') ? (
                <iframe
                  title={evidencePreview.title}
                  src={evidencePreview.objectUrl}
                  className="w-full h-[65vh]"
                />
              ) : (
                <img
                  src={evidencePreview.objectUrl}
                  alt={evidencePreview.title}
                  className="max-h-[65vh] w-auto object-contain"
                />
              )}
            </div>
            <div className="flex justify-end">
              <button
                onClick={closeEvidenceModal}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-semibold"
              >
                {t('wallet.deposit.closeModalBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
