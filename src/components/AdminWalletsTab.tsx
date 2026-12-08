import React, { useState, useEffect, useRef } from 'react';
import {
  User,
  WalletTransaction,
  WalletAdjustmentRequest,
  WalletFreezeEvent,
  WalletWithdrawalRequest,
  WalletDepositRequest,
  TreasuryReconciliationReport,
  AdminWalletSearchResult,
  WalletBalanceSummary,
  Wallet,
} from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { dollarsToCents, isOperationalCurrency } from '../config/market.ts';
import {
  Search,
  Lock,
  Unlock,
  PlusCircle,
  MinusCircle,
  RotateCcw,
  CheckCircle2,
  XCircle,
  Download,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Eye,
  X,
} from 'lucide-react';

interface AdminWalletsTabProps {
  currentUser: User;
  onBanner: (msg: { type: 'success' | 'error'; text: string } | null) => void;
}

export const AdminWalletsTab: React.FC<AdminWalletsTabProps> = ({ currentUser, onBanner }) => {
  const { t, tStatus, formatMoney, formatDateTime, formatNumber } = useLanguage();
  const isSuperAdmin = Boolean(
    currentUser?.isSuperAdmin ||
      (Array.isArray(currentUser?.roles) && currentUser.roles.includes('ROLE_SUPER_ADMIN'))
  );
  const [subTab, setSubTab] = useState<
    'DIRECTORY' | 'DEPOSITS' | 'APPROVALS' | 'WITHDRAWALS' | 'LEDGER' | 'RECONCILIATION' | 'TREASURY'
  >('DIRECTORY');
  const [overview, setOverview] = useState<any>(null);
  const [loading, setLoading] = useState(false);

  // Super Admin Manual Credit Approval Mode Governance
  const [creditApprovalMode, setCreditApprovalMode] = useState<'SINGLE' | 'DUAL'>('DUAL');
  const [selectedCreditApprovalMode, setSelectedCreditApprovalMode] = useState<'SINGLE' | 'DUAL'>('DUAL');
  const [creditModeReason, setCreditModeReason] = useState('');
  const [creditModeSaving, setCreditModeSaving] = useState(false);

  // Search & Selected Member Wallet
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'FROZEN'>('ALL');
  const [walletRows, setWalletRows] = useState<AdminWalletSearchResult[]>([]);
  const [selectedDetail, setSelectedDetail] = useState<{
    member: any;
    wallet: Wallet;
    summary: WalletBalanceSummary | null;
    transactions: WalletTransaction[];
    freezeHistory: WalletFreezeEvent[];
    adjustmentRequests: WalletAdjustmentRequest[];
    withdrawalRequests: WalletWithdrawalRequest[];
    depositRequests?: WalletDepositRequest[];
    reconciliation: any;
  } | null>(null);

  // Manual Top-Up (2-step Review -> Confirm)
  const [topUpAmount, setTopUpAmount] = useState('');
  const [topUpClass, setTopUpClass] = useState<
    'PROMO_CREDIT' | 'REFUND' | 'PAYMENT_CORRECTION' | 'VERIFIED_EXTERNAL_FUNDING' | 'OTHER_AUTHORIZED_CREDIT'
  >('REFUND');
  const [topUpReason, setTopUpReason] = useState('');
  const [topUpExtRef, setTopUpExtRef] = useState('');
  const [topUpReviewMode, setTopUpReviewMode] = useState(false);

  // Manual Debit
  const [debitAmount, setDebitAmount] = useState('');
  const [debitType, setDebitType] = useState<'MANUAL_DEBIT' | 'CORRECTION_DEBIT' | 'PROMOTIONAL_DEBIT'>('MANUAL_DEBIT');
  const [debitReason, setDebitReason] = useState('');
  const [debitExtRef, setDebitExtRef] = useState('');

  // Freeze / Unfreeze modal
  const [freezeModalMode, setFreezeModalMode] = useState<'FREEZE' | 'UNFREEZE' | null>(null);
  const [freezeReason, setFreezeReason] = useState('');

  // Compensating Reversal modal
  const [reverseTargetTx, setReverseTargetTx] = useState<WalletTransaction | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  // Member Manual Deposits Queue
  const [adminDeposits, setAdminDeposits] = useState<WalletDepositRequest[]>([]);
  const [depositStatusFilter, setDepositStatusFilter] = useState<'ALL' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED'>('ALL');
  const [depositReasons, setDepositReasons] = useState<Record<string, string>>({});
  const [adminEvidencePreview, setAdminEvidencePreview] = useState<{
    title: string;
    objectUrl: string;
    mimeType: string;
  } | null>(null);
  const activeEvidenceObjectUrlRef = useRef<string | null>(null);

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

  // Dual Approval Queue
  const [adjustments, setAdjustments] = useState<WalletAdjustmentRequest[]>([]);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});

  // Withdrawals Queue
  const [withdrawals, setWithdrawals] = useState<WalletWithdrawalRequest[]>([]);
  const [wdrNotes, setWdrNotes] = useState<Record<string, string>>({});
  const [wdrChannels, setWdrChannels] = useState<Record<string, string>>({});
  const [wdrExtRefs, setWdrExtRefs] = useState<Record<string, string>>({});
  const [wdrEvidRefs, setWdrEvidRefs] = useState<Record<string, string>>({});
  const [wdrRevRefs, setWdrRevRefs] = useState<Record<string, string>>({});
  const [wdrRevEvidRefs, setWdrRevEvidRefs] = useState<Record<string, string>>({});
  const [wdrRevFiles, setWdrRevFiles] = useState<
    Record<string, { fileName: string; mimeType: string; base64: string } | undefined>
  >({});

  // Platform Ledger & Export
  const [ledgerEntries, setLedgerEntries] = useState<WalletTransaction[]>([]);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerTotalPages, setLedgerTotalPages] = useState(1);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [ledgerFilterQ, setLedgerFilterQ] = useState('');
  const [ledgerFilterCat, setLedgerFilterCat] = useState('ALL');
  const [ledgerFilterDir, setLedgerFilterDir] = useState('ALL');
  const [ledgerFilterFrom, setLedgerFilterFrom] = useState('');
  const [ledgerFilterTo, setLedgerFilterTo] = useState('');

  // Reconciliation & Treasury
  const [reconciliationReport, setReconciliationReport] = useState<any>(null);
  const [treasuryReport, setTreasuryReport] = useState<TreasuryReconciliationReport | null>(null);

  const [busy, setBusy] = useState(false);

  const loadOverviewAndSearch = async () => {
    setLoading(true);
    try {
      const [ov, sr, modeRes] = await Promise.all([
        api.getAdminWalletsOverview(),
        api.searchAdminWallets({ q: searchQuery.trim() || undefined, status: statusFilter }),
        isSuperAdmin ? api.getWalletCreditApprovalMode().catch(() => null) : Promise.resolve(null),
      ]);
      setOverview(ov.overview);
      setWalletRows(sr.wallets || []);
      const resolvedMode =
        modeRes?.mode === 'SINGLE' || ov.overview?.creditApprovalMode === 'SINGLE' ? 'SINGLE' : 'DUAL';
      setCreditApprovalMode(resolvedMode);
      setSelectedCreditApprovalMode(resolvedMode);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  };

  const loadSelectedWallet = async (userId: string) => {
    try {
      const detail = await api.getAdminWalletDetail(userId);
      setSelectedDetail(detail);
      setTopUpReviewMode(false);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadApprovals = async () => {
    try {
      const res = await api.getAdminWalletAdjustments('ALL');
      setAdjustments(res.requests || []);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadWithdrawals = async () => {
    try {
      const res = await api.getAdminWalletWithdrawals('ALL');
      setWithdrawals(res.withdrawals || []);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadLedger = async (page = 1) => {
    try {
      const res = await api.getAdminWalletLedger({
        page,
        pageSize: 20,
        q: ledgerFilterQ.trim() || undefined,
        category: ledgerFilterCat,
        direction: ledgerFilterDir,
        fromDate: ledgerFilterFrom || undefined,
        toDate: ledgerFilterTo || undefined,
      });
      setLedgerEntries(res.entries || []);
      if (res.pagination) {
        setLedgerPage(res.pagination.page);
        setLedgerTotalPages(res.pagination.totalPages);
        setLedgerTotal(res.pagination.total);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadReconciliation = async () => {
    try {
      const res = await api.getAdminWalletReconciliation();
      setReconciliationReport(res);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadDeposits = async (statusOverride?: string) => {
    try {
      const res = await api.getAdminWalletDeposits(statusOverride ?? depositStatusFilter);
      setAdminDeposits(res.deposits || []);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  const loadTreasury = async () => {
    try {
      const res = await api.getAdminTreasuryReconciliation();
      setTreasuryReport(res);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    }
  };

  useEffect(() => {
    loadOverviewAndSearch();
  }, [statusFilter]);

  useEffect(() => {
    if (subTab === 'DEPOSITS') loadDeposits();
    if (subTab === 'APPROVALS') loadApprovals();
    if (subTab === 'WITHDRAWALS') loadWithdrawals();
    if (subTab === 'LEDGER') loadLedger(1);
    if (subTab === 'RECONCILIATION') loadReconciliation();
    if (subTab === 'TREASURY') loadTreasury();
  }, [subTab, depositStatusFilter]);

  const handleConfirmTopUp = async () => {
    if (!selectedDetail) return;
    const walletCur = String(selectedDetail.wallet.currency || 'USD').toUpperCase();
    if (!isOperationalCurrency(walletCur)) {
      onBanner({ type: 'error', text: t('wallet.legacyReadOnlyNotice', { currency: walletCur }) });
      return;
    }
    const cents = dollarsToCents(Number(topUpAmount));
    if (!Number.isSafeInteger(cents) || cents <= 0) {
      onBanner({ type: 'error', text: t('adminWallets.topUpAmountPlaceholder', { currency: 'USD' }) });
      return;
    }
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.adminTopUpWallet(selectedDetail.member.id, {
        amount: cents,
        classification: topUpClass,
        reason: topUpReason.trim(),
        externalReference: topUpExtRef.trim() || undefined,
      });
      onBanner({ type: 'success', text: res.message });
      setTopUpAmount('');
      setTopUpReason('');
      setTopUpExtRef('');
      setTopUpReviewMode(false);
      await Promise.all([loadOverviewAndSearch(), loadSelectedWallet(selectedDetail.member.id)]);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleDebitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail) return;
    const walletCur = String(selectedDetail.wallet.currency || 'USD').toUpperCase();
    if (!isOperationalCurrency(walletCur)) {
      onBanner({ type: 'error', text: t('wallet.legacyReadOnlyNotice', { currency: walletCur }) });
      return;
    }
    const cents = dollarsToCents(Number(debitAmount));
    if (!Number.isSafeInteger(cents) || cents <= 0) {
      onBanner({ type: 'error', text: t('adminWallets.debitAmountPlaceholder', { currency: 'USD' }) });
      return;
    }
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.adminDebitWallet(selectedDetail.member.id, {
        amount: cents,
        adjustmentType: debitType,
        reason: debitReason.trim(),
        externalReference: debitExtRef.trim() || undefined,
      });
      onBanner({ type: 'success', text: res.message });
      setDebitAmount('');
      setDebitReason('');
      setDebitExtRef('');
      await Promise.all([loadOverviewAndSearch(), loadSelectedWallet(selectedDetail.member.id)]);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleFreezeToggleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail || !freezeModalMode) return;
    setBusy(true);
    onBanner(null);
    try {
      const res =
        freezeModalMode === 'FREEZE'
          ? await api.adminFreezeWallet(selectedDetail.member.id, freezeReason.trim())
          : await api.adminUnfreezeWallet(selectedDetail.member.id, freezeReason.trim());
      onBanner({ type: 'success', text: res.message });
      setFreezeModalMode(null);
      setFreezeReason('');
      await Promise.all([loadOverviewAndSearch(), loadSelectedWallet(selectedDetail.member.id)]);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmReverse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail || !reverseTargetTx) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.adminReverseWalletTransaction(selectedDetail.member.id, {
        transactionId: reverseTargetTx.id,
        reason: reverseReason.trim(),
      });
      onBanner({ type: 'success', text: res.message });
      setReverseTargetTx(null);
      setReverseReason('');
      await Promise.all([loadOverviewAndSearch(), loadSelectedWallet(selectedDetail.member.id)]);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleAdjustmentDecision = async (reqId: string, decision: 'APPROVE' | 'REJECT') => {
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.decideAdminWalletAdjustment(reqId, {
        decision,
        notes: decisionNotes[reqId] || undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await Promise.all([loadApprovals(), loadOverviewAndSearch()]);
      if (selectedDetail) {
        await loadSelectedWallet(selectedDetail.member.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCreditApprovalMode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSuperAdmin || selectedCreditApprovalMode === creditApprovalMode) return;
    setCreditModeSaving(true);
    onBanner(null);
    try {
      const res = await api.updateWalletCreditApprovalMode({
        mode: selectedCreditApprovalMode,
        reason: creditModeReason.trim() || undefined,
      });
      setCreditApprovalMode(res.mode);
      setSelectedCreditApprovalMode(res.mode);
      setCreditModeReason('');
      onBanner({ type: 'success', text: res.message });
      await loadOverviewAndSearch();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setCreditModeSaving(false);
    }
  };

  const handleDepositDecision = async (dep: WalletDepositRequest, decision: 'APPROVE' | 'REJECT') => {
    const reason = (depositReasons[dep.id] || '').trim();
    if (reason.length < 5) {
      onBanner({ type: 'error', text: t('adminWallets.depositErrorReason') });
      return;
    }
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.decideAdminWalletDeposit(dep.id, { decision, reason });
      onBanner({ type: 'success', text: res.message || t('adminWallets.depositDecidedBanner', { ref: dep.request_reference, decision }) });
      await Promise.all([loadDeposits(), loadOverviewAndSearch()]);
      if (selectedDetail) {
        await loadSelectedWallet(selectedDetail.member.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenAdminDepositEvidence = async (dep: WalletDepositRequest) => {
    setBusy(true);
    onBanner(null);
    try {
      const loaded = await api.fetchDepositEvidenceObjectUrl(dep.id, true);
      revokeActiveEvidenceUrl();
      activeEvidenceObjectUrlRef.current = loaded.objectUrl;
      setAdminEvidencePreview({
        title: `${dep.request_reference} — ${dep.evidence_original_name || dep.external_reference}`,
        objectUrl: loaded.objectUrl,
        mimeType: loaded.mimeType,
      });
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const closeAdminEvidenceModal = () => {
    revokeActiveEvidenceUrl();
    setAdminEvidencePreview(null);
  };

  const handleWithdrawalReversalFileChange = (withdrawalId: string, file: File | null) => {
    if (!file) {
      setWdrRevFiles((p) => {
        const next = { ...p };
        delete next[withdrawalId];
        return next;
      });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const resultStr = typeof reader.result === 'string' ? reader.result : '';
      const base64 = resultStr.includes(',') ? resultStr.split(',')[1] : resultStr;
      setWdrRevFiles((p) => ({
        ...p,
        [withdrawalId]: {
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64,
        },
      }));
    };
    reader.readAsDataURL(file);
  };

  const handleOpenReversalEvidence = async (w: WalletWithdrawalRequest) => {
    setBusy(true);
    onBanner(null);
    try {
      const loaded = await api.fetchWithdrawalReversalEvidenceObjectUrl(w.id);
      revokeActiveEvidenceUrl();
      activeEvidenceObjectUrlRef.current = loaded.objectUrl;
      setAdminEvidencePreview({
        title: `${w.request_reference} — ${w.reversal_evidence_original_name || w.reversal_evidence_reference || 'Reversal Proof'}`,
        objectUrl: loaded.objectUrl,
        mimeType: loaded.mimeType,
      });
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleWithdrawalDecision = async (
    id: string,
    action:
      | 'APPROVE'
      | 'REJECT'
      | 'START_PROCESSING'
      | 'FLAG_RECONCILIATION'
      | 'CONFIRM_SETTLEMENT'
      | 'MARK_FAILED'
      | 'SUBMIT_PAYOUT_REVERSAL'
      | 'VERIFY_PAYOUT_REVERSAL'
      | 'FLAG_REVERSAL_RECONCILIATION'
      | 'REJECT_PAYOUT_REVERSAL'
      | 'RESOLVE_REVERSAL_KEEP_COMPLETED'
  ) => {
    if (action === 'SUBMIT_PAYOUT_REVERSAL') {
      const attached = wdrRevFiles[id];
      if (!attached?.base64 || !(wdrRevRefs[id] || '').trim() || !(wdrRevEvidRefs[id] || '').trim()) {
        onBanner({ type: 'error', text: t('adminWallets.reversalEvidenceMissingError') });
        return;
      }
    }
    setBusy(true);
    onBanner(null);
    try {
      const defaultChan = 'MANUAL_TREASURY_USD';
      const isSubmitReversal = action === 'SUBMIT_PAYOUT_REVERSAL';
      const attached = wdrRevFiles[id];
      const res = await api.decideAdminWalletWithdrawal(id, {
        action,
        notes: wdrNotes[id] || undefined,
        payoutChannel: wdrChannels[id] || (action === 'START_PROCESSING' ? defaultChan : undefined),
        externalReference: isSubmitReversal ? undefined : wdrExtRefs[id] || undefined,
        evidenceReference: isSubmitReversal ? wdrRevEvidRefs[id] || undefined : wdrEvidRefs[id] || undefined,
        reversalReference: isSubmitReversal ? wdrRevRefs[id] || undefined : undefined,
        evidenceVerificationSource: isSubmitReversal
          ? 'MANUALLY_VERIFIED_EVIDENCE'
          : undefined,
        evidenceBase64: isSubmitReversal ? attached?.base64 : undefined,
        evidenceFileName: isSubmitReversal ? attached?.fileName : undefined,
        evidenceMimeType: isSubmitReversal ? attached?.mimeType : undefined,
      });
      onBanner({ type: 'success', text: res.message });
      await Promise.all([loadWithdrawals(), loadOverviewAndSearch()]);
      if (selectedDetail) {
        await loadSelectedWallet(selectedDetail.member.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI OVERVIEW STRIP (STRICTLY SEGREGATED BY CURRENCY) */}
      {overview && (
        <div className="space-y-3">
          {Array.isArray(overview.byCurrency) && overview.byCurrency.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {[...overview.byCurrency]
                .sort((a: any, b: any) => (a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : String(a.currency).localeCompare(String(b.currency))))
                .map((row: any) => (
                <div
                  key={row.currency}
                  className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-2.5"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-white flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300 font-mono">
                        {row.currency}
                      </span>
                      <span>
                        {row.currency === 'USD'
                          ? t('adminWallets.poolUsd')
                          : t('adminWallets.poolLegacy', { currency: row.currency })}
                      </span>
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">
                      {t('adminWallets.poolMeta', { wallets: row.walletCount, frozen: row.frozenCount })}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                    <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[10px] text-slate-400">{t('adminWallets.bucketWithdrawable')}</div>
                      <div className="font-bold text-amber-300 font-mono tabular-nums">
                        {formatMoney(row.availableBalance, row.currency)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[10px] text-slate-400">{t('adminWallets.bucketPromo')}</div>
                      <div className="font-bold text-purple-300 font-mono tabular-nums">
                        {formatMoney(row.promotionalBalance, row.currency)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[10px] text-slate-400">{t('adminWallets.bucketReserved')}</div>
                      <div className="font-bold text-sky-400 font-mono tabular-nums">
                        {formatMoney(row.reservedBalance, row.currency)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800">
                      <div className="text-[10px] text-slate-400">{t('adminWallets.bucketDisbursed')}</div>
                      <div className="font-bold text-emerald-400 font-mono tabular-nums">
                        {formatMoney(row.paidEarnings, row.currency)}
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
                <div className="text-[11px] text-slate-400">{t('adminWallets.frozenWallets')}</div>
                <div className="text-base font-bold text-red-400 font-mono tabular-nums">
                  {overview.frozenWalletsCount}
                </div>
              </div>
              <div className="p-4 rounded-xl bg-[#101827] border border-slate-800 space-y-1">
                <div className="text-[11px] text-slate-400">{t('adminWallets.minPayoutLabel')}</div>
                <div className="text-sm font-bold text-white font-mono tabular-nums">
                  {formatMoney(overview.minimumWithdrawalUsdCents || overview.minimumWithdrawalRwf || 1000, 'USD')}
                </div>
              </div>
            </div>
          )}
          <div className="text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-2 px-1">
            <span>{t('adminWallets.segregationRule')}</span>
            <span className="font-mono text-slate-300">
              {t('adminWallets.frozenSummary', {
                frozen: overview.frozenWalletsCount,
                threshold: formatMoney(overview.dualApprovalThresholdUsdCents || overview.dualApprovalThresholdRwf || 5000, 'USD'),
              })}
            </span>
          </div>
        </div>
      )}

      {/* SUPER ADMIN-ONLY MANUAL CREDIT APPROVAL MODE CONTROL */}
      {isSuperAdmin && (
        <form
          onSubmit={handleSaveCreditApprovalMode}
          className="p-4 rounded-2xl bg-[#101827] border border-amber-500/30 space-y-3 text-xs"
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-400" />
                <span className="font-bold text-white font-display">
                  {t('adminWallets.creditApprovalModeTitle')}
                </span>
                <span
                  className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold border ${
                    creditApprovalMode === 'SINGLE'
                      ? 'bg-sky-500/15 text-sky-300 border-sky-500/40'
                      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                  }`}
                >
                  {creditApprovalMode === 'SINGLE'
                    ? t('adminWallets.creditApprovalModeBadgeSingle')
                    : t('adminWallets.creditApprovalModeBadgeDual')}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                {t('adminWallets.creditApprovalModeSub')}
              </p>
              {overview && (
                <div className="text-[11px] font-mono text-slate-300">
                  {t('adminWallets.creditApprovalModeScopeNote', {
                    mode: creditApprovalMode,
                    threshold: formatMoney(overview.dualApprovalThresholdUsdCents || overview.dualApprovalThresholdRwf || 5000, 'USD'),
                    reversal: overview.reversalRequiresDualApproval ? 'DUAL (ON)' : 'OFF',
                  })}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setSelectedCreditApprovalMode('DUAL')}
                className={`px-3 py-1.5 rounded-lg font-semibold border ${
                  selectedCreditApprovalMode === 'DUAL'
                    ? 'bg-emerald-500/20 text-emerald-200 border-emerald-500/50'
                    : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-slate-200'
                }`}
              >
                {t('adminWallets.creditApprovalModeOptionDual')}
              </button>
              <button
                type="button"
                onClick={() => setSelectedCreditApprovalMode('SINGLE')}
                className={`px-3 py-1.5 rounded-lg font-semibold border ${
                  selectedCreditApprovalMode === 'SINGLE'
                    ? 'bg-sky-500/20 text-sky-200 border-sky-500/50'
                    : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-slate-200'
                }`}
              >
                {t('adminWallets.creditApprovalModeOptionSingle')}
              </button>
            </div>
          </div>

          {selectedCreditApprovalMode !== creditApprovalMode && (
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1 border-t border-slate-800/80">
              <input
                type="text"
                maxLength={500}
                value={creditModeReason}
                onChange={(e) => setCreditModeReason(e.target.value)}
                placeholder={t('adminWallets.creditApprovalModeReasonPlaceholder')}
                className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
              />
              <button
                type="submit"
                disabled={creditModeSaving}
                className="px-4 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold disabled:opacity-50"
              >
                {creditModeSaving
                  ? t('adminWallets.creditApprovalModeSavingBtn')
                  : t('adminWallets.creditApprovalModeSaveBtn')}
              </button>
            </div>
          )}
        </form>
      )}

      {/* SUB-NAVIGATION */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setSubTab('DIRECTORY')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border ${
            subTab === 'DIRECTORY'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          {t('adminWallets.subTab.DIRECTORY')}
        </button>
        <button
          onClick={() => setSubTab('DEPOSITS')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border ${
            subTab === 'DEPOSITS'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          {t('adminWallets.subTab.DEPOSITS')}
        </button>
        <button
          onClick={() => setSubTab('APPROVALS')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border flex items-center gap-1.5 ${
            subTab === 'APPROVALS'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          <span>{t('adminWallets.subTab.APPROVALS')}</span>
          {(overview?.pendingAdjustmentsCount || 0) > 0 && (
            <span className="px-1.5 py-0.2 rounded-full bg-amber-500/30 text-amber-200 text-[10px]">
              {overview.pendingAdjustmentsCount}
            </span>
          )}
        </button>
        <button
          onClick={() => setSubTab('WITHDRAWALS')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border flex items-center gap-1.5 ${
            subTab === 'WITHDRAWALS'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          <span>{t('adminWallets.subTab.WITHDRAWALS')}</span>
          {(overview?.pendingWithdrawalsCount || 0) > 0 && (
            <span className="px-1.5 py-0.2 rounded-full bg-sky-500/30 text-sky-200 text-[10px]">
              {overview.pendingWithdrawalsCount}
            </span>
          )}
        </button>
        <button
          onClick={() => setSubTab('LEDGER')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border ${
            subTab === 'LEDGER'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          {t('adminWallets.subTab.LEDGER')}
        </button>
        <button
          onClick={() => setSubTab('RECONCILIATION')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border ${
            subTab === 'RECONCILIATION'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          {t('adminWallets.subTab.RECONCILIATION')}
        </button>
        <button
          onClick={() => setSubTab('TREASURY')}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold border ${
            subTab === 'TREASURY'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-[#101827] text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          {t('adminWallets.subTab.TREASURY')}
        </button>
      </div>

      {/* VIEW 1: MEMBER SEARCH DIRECTORY + SELECTED WALLET INSPECTOR */}
      {subTab === 'DIRECTORY' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white font-display">{t('adminWallets.searchTitle')}</h3>
              <button
                onClick={loadOverviewAndSearch}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                title={t('common.refresh')}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                loadOverviewAndSearch();
              }}
              className="flex gap-2"
            >
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('adminWallets.searchPlaceholder')}
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                />
              </div>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as any)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
              >
                <option value="ALL">{t('adminWallets.filterAll')}</option>
                <option value="ACTIVE">{t('adminWallets.filterActive')}</option>
                <option value="FROZEN">{t('adminWallets.filterFrozen')}</option>
              </select>
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white"
              >
                {t('adminWallets.findBtn')}
              </button>
            </form>

            <div className="space-y-2 max-h-[540px] overflow-y-auto pr-1">
              {walletRows.map((w) => {
                const isSelected = selectedDetail?.wallet?.id === w.id;
                const isFrozen = String(w.status || 'ACTIVE') === 'FROZEN';
                return (
                  <button
                    key={w.id}
                    onClick={() => loadSelectedWallet(w.user_id)}
                    className={`w-full text-left p-3.5 rounded-xl border transition-all text-xs space-y-1.5 ${
                      isSelected
                        ? 'bg-amber-500/10 border-amber-500/50'
                        : 'bg-slate-900/70 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-white truncate">
                        {[w.first_name, w.last_name].filter(Boolean).join(' ') || w.email}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          isFrozen
                            ? 'bg-red-500/20 text-red-300'
                            : 'bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {tStatus(w.status || 'ACTIVE')}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 truncate">{w.email}</div>
                    <div className="flex items-center justify-between font-mono text-[11px] pt-1">
                      <span className="text-amber-300 font-bold">
                        {t('adminWallets.availShort', { amount: formatMoney(Number(w.available_balance || 0), w.currency || 'USD') })}
                      </span>
                      <span className="text-purple-300">
                        {t('adminWallets.promoShort', { amount: formatMoney(Number(w.promotional_balance || 0), w.currency || 'USD') })}
                      </span>
                    </div>
                  </button>
                );
              })}
              {walletRows.length === 0 && (
                <div className="py-8 text-center text-xs text-slate-500">{t('adminWallets.noMatchedWallets')}</div>
              )}
            </div>
          </div>

          <div className="lg:col-span-7 space-y-5">
            {!selectedDetail ? (
              <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400">
                {t('adminWallets.selectPrompt')}
              </div>
            ) : (
              <div className="space-y-5">
                {/* Selected Member Header + Freeze Control */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-base font-bold text-white font-display">
                          {[selectedDetail.member.firstName, selectedDetail.member.lastName].filter(Boolean).join(' ') ||
                            selectedDetail.member.email}
                        </h3>
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            selectedDetail.wallet.status === 'FROZEN'
                              ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                              : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                          }`}
                        >
                          {tStatus(selectedDetail.wallet.status || 'ACTIVE')}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            selectedDetail.reconciliation?.isBalanced
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-red-500/20 text-red-300'
                          }`}
                        >
                          {selectedDetail.reconciliation?.isBalanced
                            ? t('adminWallets.ledgerBalancedBadge')
                            : t('adminWallets.ledgerDiscrepancyBadge')}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono mt-1">
                        {t('adminWallets.memberMeta', {
                          memberId: selectedDetail.member.id,
                          walletId: selectedDetail.wallet.id,
                          kyc: tStatus(selectedDetail.member.kycStatus || 'N/A'),
                        })}
                      </div>
                    </div>

                    {selectedDetail.wallet.status === 'FROZEN' ? (
                      <button
                        onClick={() => {
                          setFreezeModalMode('UNFREEZE');
                          setFreezeReason('');
                        }}
                        className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1.5"
                      >
                        <Unlock className="w-3.5 h-3.5" />
                        <span>{t('adminWallets.unfreezeBtn')}</span>
                      </button>
                    ) : (
                      <button
                        onClick={() => {
                          setFreezeModalMode('FREEZE');
                          setFreezeReason('');
                        }}
                        className="px-3.5 py-2 rounded-xl bg-red-900/70 hover:bg-red-800 border border-red-700 text-xs font-bold text-red-100 flex items-center gap-1.5"
                      >
                        <Lock className="w-3.5 h-3.5" />
                        <span>{t('adminWallets.freezeBtn')}</span>
                      </button>
                    )}
                  </div>

                  {selectedDetail.wallet.status === 'FROZEN' && (
                    <div className="p-3 rounded-xl bg-red-950/60 border border-red-800 text-xs text-red-200">
                      <strong>{t('adminWallets.frozenReasonLabel')}</strong> {selectedDetail.wallet.freeze_reason}
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs font-mono">
                    <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                      <div className="text-[10px] text-slate-400 font-sans">{t('adminWallets.bucketWithdrawable')}</div>
                      <div className="font-bold text-amber-300">
                        {formatMoney(Number(selectedDetail.wallet.available_balance || 0), selectedDetail.wallet.currency || 'USD')}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                      <div className="text-[10px] text-slate-400 font-sans">{t('adminWallets.promoRestricted')}</div>
                      <div className="font-bold text-purple-300">
                        {formatMoney(Number(selectedDetail.wallet.promotional_balance || 0), selectedDetail.wallet.currency || 'USD')}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                      <div className="text-[10px] text-slate-400 font-sans">{t('adminWallets.pendingQa')}</div>
                      <div className="font-bold text-slate-200">
                        {formatMoney(Number(selectedDetail.wallet.pending_balance || 0), selectedDetail.wallet.currency || 'USD')}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                      <div className="text-[10px] text-slate-400 font-sans">{t('adminWallets.bucketReserved')}</div>
                      <div className="font-bold text-sky-400">
                        {formatMoney(Number(selectedDetail.wallet.reserved_payout_balance || 0), selectedDetail.wallet.currency || 'USD')}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800">
                      <div className="text-[10px] text-slate-400 font-sans">{t('adminWallets.totalPaidOut')}</div>
                      <div className="font-bold text-emerald-400">
                        {formatMoney(Number(selectedDetail.wallet.total_paid_earnings || 0), selectedDetail.wallet.currency || 'USD')}
                      </div>
                    </div>
                  </div>
                </div>

                {/* MANUAL TOP-UP (2-STEP REVIEW -> CONFIRM) & MANUAL DEBIT FORMS */}
                {(() => {
                  const selectedCur = String(selectedDetail.wallet.currency || 'USD').toUpperCase();
                  const isUsdSelected = isOperationalCurrency(selectedCur);
                  const topUpCents = dollarsToCents(Number(topUpAmount));
                  return !isUsdSelected ? (
                    <div className="p-4 rounded-2xl bg-slate-900/80 border border-amber-800/50 text-xs text-amber-200">
                      {t('wallet.legacyReadOnlyNotice', { currency: selectedCur })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Manual Credit */}
                      <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3 text-xs">
                        <div className="flex items-center gap-1.5 font-bold text-emerald-300">
                          <PlusCircle className="w-4 h-4" />
                          <span>{t('adminWallets.topUpTitle')}</span>
                        </div>
                        {!topUpReviewMode ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              setTopUpReviewMode(true);
                            }}
                            className="space-y-2.5"
                          >
                            <input
                              type="number"
                              min={0.01}
                              step="0.01"
                              required
                              value={topUpAmount}
                              onChange={(e) => setTopUpAmount(e.target.value)}
                              placeholder={t('adminWallets.topUpAmountPlaceholder', { currency: 'USD' })}
                              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                            />
                            <select
                              value={topUpClass}
                              onChange={(e) => setTopUpClass(e.target.value as any)}
                              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                            >
                              <option value="REFUND">{t('adminWallets.classRefund')}</option>
                              <option value="PROMO_CREDIT">{t('adminWallets.classPromo')}</option>
                              <option value="PAYMENT_CORRECTION">{t('adminWallets.classCorrection')}</option>
                              <option value="VERIFIED_EXTERNAL_FUNDING">{t('adminWallets.classExternal')}</option>
                              <option value="OTHER_AUTHORIZED_CREDIT">{t('adminWallets.classOther')}</option>
                            </select>
                            <input
                              type="text"
                              required
                              minLength={5}
                              value={topUpReason}
                              onChange={(e) => setTopUpReason(e.target.value)}
                              placeholder={t('adminWallets.topUpReasonPlaceholder')}
                              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                            />
                            <input
                              type="text"
                              value={topUpExtRef}
                              onChange={(e) => setTopUpExtRef(e.target.value)}
                              placeholder={t('adminWallets.topUpExtRefPlaceholder')}
                              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                            />
                            <button
                              type="submit"
                              className="w-full py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
                            >
                              {t('adminWallets.reviewCreditBtn')}
                            </button>
                          </form>
                        ) : (
                          <div className="p-3.5 rounded-xl bg-emerald-950/40 border border-emerald-700 space-y-2.5">
                            <div className="font-bold text-emerald-200">{t('adminWallets.confirmTopUpTitle')}</div>
                            <div className="text-slate-300 space-y-1">
                              <div>{t('adminWallets.memberLabel')} <strong>{selectedDetail.member.email}</strong></div>
                              <div>
                                {t('adminWallets.amountLabel')}{' '}
                                <strong className="font-mono text-white">
                                  {formatMoney(topUpCents, 'USD')}
                                </strong>
                              </div>
                              <div>{t('adminWallets.classLabel')} <strong>{tStatus(topUpClass)}</strong></div>
                              <div>{t('adminWallets.reasonLabel')} {topUpReason}</div>
                              <div className="text-amber-300 font-semibold pt-1">
                                {(overview?.creditApprovalMode || creditApprovalMode) === 'SINGLE'
                                  ? t('adminWallets.manualCreditSuperAdminQueueNoticeSingle')
                                  : t('adminWallets.manualCreditSuperAdminQueueNotice')}
                              </div>
                            </div>
                            <div className="flex gap-2">
                              <button
                                onClick={handleConfirmTopUp}
                                disabled={busy}
                                className="flex-1 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-50"
                              >
                                {busy ? t('adminWallets.postingBtn') : t('adminWallets.confirmExecuteBtn')}
                              </button>
                              <button
                                onClick={() => setTopUpReviewMode(false)}
                                className="px-3 py-2 rounded-lg bg-slate-800 text-slate-200 font-semibold"
                              >
                                {t('adminWallets.editBtn')}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Manual Debit / Correction */}
                      <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3 text-xs">
                        <div className="flex items-center gap-1.5 font-bold text-amber-300">
                          <MinusCircle className="w-4 h-4" />
                          <span>{t('adminWallets.debitTitle')}</span>
                        </div>
                        <form onSubmit={handleDebitSubmit} className="space-y-2.5">
                          <input
                            type="number"
                            min={0.01}
                            step="0.01"
                            required
                            value={debitAmount}
                            onChange={(e) => setDebitAmount(e.target.value)}
                            placeholder={t('adminWallets.debitAmountPlaceholder', { currency: 'USD' })}
                            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                          />
                          <select
                            value={debitType}
                            onChange={(e) => setDebitType(e.target.value as any)}
                            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                          >
                            <option value="MANUAL_DEBIT">{t('adminWallets.debitTypeManual')}</option>
                            <option value="CORRECTION_DEBIT">{t('adminWallets.debitTypeCorrection')}</option>
                            <option value="PROMOTIONAL_DEBIT">{t('adminWallets.debitTypePromo')}</option>
                          </select>
                          <input
                            type="text"
                            required
                            minLength={5}
                            value={debitReason}
                            onChange={(e) => setDebitReason(e.target.value)}
                            placeholder={t('adminWallets.debitReasonPlaceholder')}
                            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                          />
                          <input
                            type="text"
                            value={debitExtRef}
                            onChange={(e) => setDebitExtRef(e.target.value)}
                            placeholder={t('adminWallets.debitExtRefPlaceholder')}
                            className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                          />
                          <button
                            type="submit"
                            disabled={busy}
                            className="w-full py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold disabled:opacity-50"
                          >
                            {busy ? t('adminWallets.submittingBtn') : t('adminWallets.postDebitBtn')}
                          </button>
                        </form>
                      </div>
                    </div>
                  );
                })()}

                {/* Selected Wallet Recent Manual Deposits */}
                {selectedDetail.depositRequests && selectedDetail.depositRequests.length > 0 && (
                  <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                    <h4 className="text-sm font-bold text-white font-display">
                      {t('adminWallets.depositHistoryTitle')} ({selectedDetail.depositRequests.length})
                    </h4>
                    <div className="space-y-2 text-xs">
                      {selectedDetail.depositRequests.slice(0, 5).map((dep) => (
                        <div
                          key={dep.id}
                          className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 flex flex-wrap items-center justify-between gap-2"
                        >
                          <div>
                            <span className="font-mono font-bold text-amber-300">{dep.request_reference}</span>
                            <span className="ml-2 text-slate-300">{formatMoney(Number(dep.amount), dep.currency || 'USD')}</span>
                            <span className="ml-2 font-mono text-slate-400">({dep.external_reference})</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px] font-semibold">
                              {tStatus(dep.status)}
                            </span>
                            {dep.has_evidence && (
                              <button
                                type="button"
                                onClick={() => handleOpenAdminDepositEvidence(dep)}
                                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 text-[10px] font-semibold"
                              >
                                {t('adminWallets.depositViewEvidenceBtn')}
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Selected Wallet Transaction History with Compensating Reversal Action */}
                <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-3">
                  <h4 className="text-sm font-bold text-white font-display">
                    {t('adminWallets.historyTitle', { count: selectedDetail.transactions.length })}
                  </h4>
                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                          <th className="py-2">{t('adminWallets.colDate')}</th>
                          <th className="py-2">{t('adminWallets.colRefType')}</th>
                          <th className="py-2">{t('adminWallets.colReasonDesc')}</th>
                          <th className="py-2 text-right">{t('adminWallets.colAmount')}</th>
                          <th className="py-2 text-right">{t('adminWallets.colAfter')}</th>
                          <th className="py-2 text-right">{t('adminWallets.colReverse')}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60 font-mono">
                        {selectedDetail.transactions.map((tx) => {
                          const hasDelta = tx.balance_after !== tx.balance_before || tx.transaction_type === 'PROMOTIONAL_CREDIT';
                          const alreadyReversed = Boolean(tx.reversed_by_tx_id);
                          const isReversal = tx.transaction_type === 'COMPENSATING_REVERSAL';
                          return (
                            <tr key={tx.id} className="hover:bg-slate-900/40">
                              <td className="py-2.5 text-[10px] text-slate-400 whitespace-nowrap">
                                {formatDateTime(tx.created_at)}
                              </td>
                              <td className="py-2.5 text-[10px]">
                                <div className="text-amber-300">{tx.transaction_reference || tx.id.slice(0, 12)}</div>
                                <div className="text-slate-400">{tStatus(tx.transaction_type)}</div>
                              </td>
                              <td className="py-2.5 font-sans text-slate-200 max-w-[200px] truncate">
                                {tx.description}
                                {tx.actor_email && (
                                  <div className="text-[10px] text-slate-400 font-mono">
                                    {t('adminWallets.actorLine', { email: tx.actor_email })}
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 text-right font-bold text-white whitespace-nowrap">
                                {formatMoney(Number(tx.amount), tx.currency || selectedDetail.wallet.currency || 'USD')}
                              </td>
                              <td className="py-2.5 text-right text-amber-300 whitespace-nowrap">
                                {formatMoney(Number(tx.balance_after), tx.currency || selectedDetail.wallet.currency || 'USD')}
                              </td>
                              <td className="py-2.5 text-right">
                                {hasDelta && !alreadyReversed && !isReversal ? (
                                  <button
                                    onClick={() => {
                                      setReverseTargetTx(tx);
                                      setReverseReason('');
                                    }}
                                    className="px-2 py-1 rounded bg-slate-800 hover:bg-purple-900/70 text-purple-200 text-[10px] inline-flex items-center gap-1"
                                    title={t('adminWallets.reverseTitle')}
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    <span>{t('adminWallets.reverseBtn')}</span>
                                  </button>
                                ) : alreadyReversed ? (
                                  <span className="text-[10px] text-purple-300">{t('adminWallets.reversedTag')}</span>
                                ) : (
                                  <span className="text-[10px] text-slate-600">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 1B: MEMBER MANUAL DEPOSITS REVIEW QUEUE */}
      {subTab === 'DEPOSITS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display">{t('adminWallets.depositsTitle')}</h3>
              <p className="text-xs text-slate-400">{t('adminWallets.depositsSub')}</p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <select
                value={depositStatusFilter}
                onChange={(e) => setDepositStatusFilter(e.target.value as any)}
                className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white"
              >
                <option value="ALL">{t('adminWallets.depositsFilterAll')}</option>
                <option value="PENDING_REVIEW">{tStatus('PENDING_REVIEW')}</option>
                <option value="APPROVED">{tStatus('APPROVED')}</option>
                <option value="REJECTED">{tStatus('REJECTED')}</option>
              </select>
              <button
                onClick={() => loadDeposits()}
                className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                title={t('common.refresh')}
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="space-y-3">
            {adminDeposits.map((dep) => {
              const isSelfDeposit = dep.user_id === currentUser.id;
              const badgeCls =
                dep.status === 'APPROVED'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : dep.status === 'REJECTED'
                    ? 'bg-red-500/20 text-red-300'
                    : 'bg-amber-500/20 text-amber-300';
              return (
                <div
                  key={dep.id}
                  className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col gap-3 text-xs"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-amber-300">{dep.request_reference}</span>
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${badgeCls}`}>
                          {tStatus(dep.status)}
                        </span>
                        {dep.wallet_status === 'FROZEN' && (
                          <span className="px-2 py-0.5 rounded bg-red-500/20 text-red-300 text-[10px] font-bold">
                            {t('adminWallets.walletFrozenBadge')}
                          </span>
                        )}
                      </div>
                      <div className="text-white font-semibold">
                        {dep.member_email || dep.user_id} ·{' '}
                        <span className="font-mono text-amber-300">
                          {formatMoney(Number(dep.amount), dep.currency || 'USD')}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-300 font-mono">
                        {t('adminWallets.depositRefMeta', {
                          method: dep.payment_method,
                          extRef: dep.external_reference,
                        })}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {t('adminWallets.requestedMeta', { date: formatDateTime(dep.created_at) })}
                        {dep.reviewed_by_email && ` · ${dep.reviewed_by_email}`}
                        {dep.posted_transaction_reference && ` · TX: ${dep.posted_transaction_reference}`}
                      </div>
                      {dep.review_reason && (
                        <div className="text-[11px] text-slate-200">{t('adminWallets.reasonLabel')} {dep.review_reason}</div>
                      )}
                      {dep.notes && (
                        <div className="text-[11px] text-slate-400">{dep.notes}</div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {dep.has_evidence ? (
                        <button
                          type="button"
                          onClick={() => handleOpenAdminDepositEvidence(dep)}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold flex items-center gap-1.5"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>{t('adminWallets.depositViewEvidenceBtn')}</span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-500">{t('adminWallets.depositNoEvidence')}</span>
                      )}
                    </div>
                  </div>

                  {dep.status === 'PENDING_REVIEW' && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/70">
                      {isSelfDeposit ? (
                        <span className="px-3 py-1.5 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                          {t('adminWallets.depositSelfLock')}
                        </span>
                      ) : (
                        <>
                          <input
                            type="text"
                            placeholder={t('adminWallets.depositReasonPlaceholder')}
                            value={depositReasons[dep.id] || ''}
                            onChange={(e) => setDepositReasons((p) => ({ ...p, [dep.id]: e.target.value }))}
                            className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleDepositDecision(dep, 'APPROVE')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{t('adminWallets.depositApproveBtn')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDepositDecision(dep, 'REJECT')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-red-900 hover:bg-red-800 text-white font-bold flex items-center gap-1"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{t('adminWallets.depositRejectBtn')}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {adminDeposits.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-500">{t('adminWallets.depositsNoRequests')}</div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 2: DUAL-APPROVAL QUEUE */}
      {subTab === 'APPROVALS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-white font-display">
                {t('adminWallets.approvalsTitle')}
              </h3>
              <p className="text-xs text-slate-400">
                {t('adminWallets.approvalsSub')}
              </p>
            </div>
            <button onClick={loadApprovals} className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200" title={t('common.refresh')}>
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-3">
            {adjustments.map((r) => {
              const isManualCredit = r.action_type === 'MANUAL_CREDIT';
              const itemRequiresDual = isManualCredit
                ? Number(r.requires_dual_approval ?? 1) !== 0
                : true;
              const requiresSuperAdmin =
                isManualCredit || Number(r.requires_super_admin_approval ?? 0) === 1;
              const isBeneficiary = r.user_id === currentUser.id;
              const isRequesterSelfLocked = r.requested_by === currentUser.id;
              const isMissingSuperAdminRole = requiresSuperAdmin && !isSuperAdmin;
              return (
                <div
                  key={r.id}
                  className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-amber-300">{r.request_reference}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px] font-bold">
                        {tStatus(r.action_type)}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          itemRequiresDual
                            ? 'bg-slate-800 text-amber-200 border border-amber-500/30'
                            : 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                        }`}
                      >
                        {itemRequiresDual
                          ? t('adminWallets.adjBadgeDual')
                          : t('adminWallets.adjBadgeSingle')}
                      </span>
                      {requiresSuperAdmin && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-200 border border-amber-500/40">
                          {t('adminWallets.adjBadgeSuperAdminOnly')}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          r.status === 'PENDING_APPROVAL'
                            ? 'bg-amber-500/20 text-amber-300'
                            : r.status === 'APPROVED'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-red-500/20 text-red-300'
                        }`}
                      >
                        {tStatus(r.status)}
                      </span>
                    </div>
                    <div className="text-white font-semibold">
                      {t('adminWallets.requestedSummaryLine', {
                        member: r.member_email || r.user_id,
                        amount: formatMoney(Number(r.amount), (r as any).currency || 'USD'),
                      })}
                      {r.is_withdrawable === 0 && t('adminWallets.promoNonWithdrawable')}
                    </div>
                    <div className="text-slate-300">{t('adminWallets.reasonLabel')} {r.reason}</div>
                    <div className="text-[11px] text-slate-400 font-mono">
                      {t('adminWallets.requestedBy', {
                        email: r.requested_by_email || r.requested_by,
                        date: formatDateTime(r.created_at),
                      })}
                    </div>
                    {r.status === 'PENDING_APPROVAL' && isManualCredit && !isBeneficiary && !isRequesterSelfLocked && !isMissingSuperAdminRole && (
                      <div className={`text-[11px] ${itemRequiresDual ? 'text-amber-300' : 'text-sky-300'}`}>
                        {itemRequiresDual
                          ? t('adminWallets.superAdminCreditDualCanApproveNote')
                          : t('adminWallets.superAdminCreditSingleCanApproveNote')}
                      </div>
                    )}
                  </div>

                  {r.status === 'PENDING_APPROVAL' && (
                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                      {isBeneficiary ? (
                        <span className="px-3 py-2 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                          {t('adminWallets.beneficiaryLockSelf')}
                        </span>
                      ) : isMissingSuperAdminRole ? (
                        <span className="px-3 py-2 rounded-lg bg-amber-950/60 border border-amber-700 text-amber-200 text-[11px] font-semibold">
                          {t('adminWallets.superAdminOnlyLock')}
                        </span>
                      ) : isRequesterSelfLocked ? (
                        <span className="px-3 py-2 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                          {itemRequiresDual
                            ? t('adminWallets.dualLockSelf')
                            : t('adminWallets.singleLockSelf')}
                        </span>
                      ) : (
                        <>
                          <input
                            type="text"
                            placeholder={t('adminWallets.approvalNotesPlaceholder')}
                            value={decisionNotes[r.id] || ''}
                            onChange={(e) => setDecisionNotes((p) => ({ ...p, [r.id]: e.target.value }))}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                          />
                          <button
                            onClick={() => handleAdjustmentDecision(r.id, 'APPROVE')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>{t('adminWallets.approveAdjBtn')}</span>
                          </button>
                          <button
                            onClick={() => handleAdjustmentDecision(r.id, 'REJECT')}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-red-900 hover:bg-red-800 text-white font-bold flex items-center gap-1"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>{t('adminWallets.rejectAdjBtn')}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {adjustments.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-500">{t('adminWallets.noAdjustments')}</div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 3: MEMBER WITHDRAWAL REQUESTS MANAGEMENT */}
      {subTab === 'WITHDRAWALS' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-white font-display">{t('adminWallets.withdrawalsTitle')}</h3>
              <p className="text-xs text-slate-400">
                {t('adminWallets.withdrawalsSub')}
              </p>
            </div>
            <button onClick={loadWithdrawals} className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200" title={t('common.refresh')}>
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>

          <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-[11px] text-slate-300 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>{t('adminWallets.payoutNotice')}</span>
          </div>

          <div className="space-y-3">
            {withdrawals.map((w) => {
              const isSelfProcessor = Boolean(w.processed_by && w.processed_by === currentUser.id);
              return (
                <div
                  key={w.id}
                  className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col gap-3 text-xs"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold text-amber-300">{w.request_reference}</span>
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            w.status === 'COMPLETED'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : w.status === 'RECONCILIATION_REQUIRED' || w.status === 'REVERSAL_RECONCILIATION_REQUIRED'
                                ? 'bg-orange-500/20 text-orange-300'
                                : w.status === 'PROCESSING'
                                  ? 'bg-indigo-500/20 text-indigo-300'
                                  : w.status === 'APPROVED'
                                    ? 'bg-sky-500/20 text-sky-300'
                                    : w.status === 'REVERSED' || w.status === 'REVERSAL_PENDING'
                                      ? 'bg-purple-500/20 text-purple-300'
                                      : w.status === 'REJECTED' || w.status === 'FAILED'
                                        ? 'bg-red-500/20 text-red-300'
                                        : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          {tStatus(w.status)}
                        </span>
                        {w.wallet_status === 'FROZEN' && (
                          <span className="px-2 py-0.5 rounded bg-red-500/20 text-red-300 text-[10px] font-bold">
                            {t('adminWallets.walletFrozenBadge')}
                          </span>
                        )}
                      </div>
                      <div className="text-white font-semibold">
                        {w.member_email} · <span className="font-mono text-amber-300">{formatMoney(Number(w.amount), w.currency || 'USD')}</span> →{' '}
                        <span className="font-mono">{w.destination_phone}</span>
                        {!isOperationalCurrency(w.currency || 'USD') && (
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 text-[10px] font-mono">
                            {t('wallet.legacyReadOnlyShort', { currency: w.currency })}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {t('adminWallets.requestedMeta', { date: formatDateTime(w.created_at) })}
                        {w.approved_by_email && t('adminWallets.approvedMeta', { email: w.approved_by_email })}
                        {w.processed_by_email && t('adminWallets.processedMeta', { email: w.processed_by_email })}
                        {w.verified_by_email && t('adminWallets.verifiedMeta', { email: w.verified_by_email })}
                        {w.reversed_by_email &&
                          t('adminWallets.reversedMeta', {
                            email: w.reversed_by_email,
                            ref: w.reversal_external_reference || '—',
                          })}
                      </div>
                      {(w.external_reference || w.evidence_reference || w.reconciliation_notes || w.failure_reason || w.reversal_reason) && (
                        <div className="text-[11px] font-mono text-slate-300 space-y-0.5 pt-1">
                          {w.external_reference && (
                            <div>
                              {t('adminWallets.channelMeta', {
                                channel: w.payout_channel || w.payout_method || '—',
                                extRef: w.external_reference || '—',
                                evidRef: w.evidence_reference || '—',
                              })}
                            </div>
                          )}
                          {w.reconciliation_notes && (
                            <div className="text-purple-300 font-sans">
                              {t('adminWallets.reconNotesLine', { notes: w.reconciliation_notes })}
                            </div>
                          )}
                          {w.reversal_reason && (
                            <div className="text-purple-200 font-sans">
                              {w.reversal_reason}
                            </div>
                          )}
                          {w.reversal_evidence_source && (
                            <div className="text-[10px] font-sans text-slate-300">
                              {w.reversal_provider_api_confirmed
                                ? t('adminWallets.reversalProviderApiModeBadge')
                                : t('adminWallets.reversalManualModeBadge')}
                            </div>
                          )}
                          {w.failure_reason && (
                            <div className="text-red-300 font-sans">
                              {t('adminWallets.failureReasonLine', { reason: w.failure_reason })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {w.status === 'PENDING' && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/70">
                      <input
                        type="text"
                        placeholder={t('adminWallets.wdrDecisionPlaceholder')}
                        value={wdrNotes[w.id] || ''}
                        onChange={(e) => setWdrNotes((p) => ({ ...p, [w.id]: e.target.value }))}
                        className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                      />
                      <button
                        onClick={() => handleWithdrawalDecision(w.id, 'APPROVE')}
                        disabled={busy || w.wallet_status === 'FROZEN'}
                        className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold disabled:opacity-40"
                      >
                        {t('adminWallets.approveWithdrawalBtn')}
                      </button>
                      <button
                        onClick={() => handleWithdrawalDecision(w.id, 'REJECT')}
                        disabled={busy}
                        className="px-3 py-1.5 rounded-lg bg-red-900 hover:bg-red-800 text-white font-bold"
                      >
                        {t('adminWallets.rejectWithdrawalBtn')}
                      </button>
                    </div>
                  )}

                  {w.status === 'APPROVED' && (
                    !isOperationalCurrency(w.currency || 'USD') ? (
                      <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-amber-300">
                        {t('wallet.legacyReadOnlyNotice', { currency: w.currency })}
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-4 gap-2 pt-2 border-t border-slate-800/70">
                        <select
                          value={wdrChannels[w.id] || 'MANUAL_TREASURY_USD'}
                          onChange={(e) => setWdrChannels((p) => ({ ...p, [w.id]: e.target.value }))}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                        >
                          <option value="MANUAL_TREASURY_USD">{t('adminWallets.wdrChannel.MANUAL_TREASURY_USD')}</option>
                          <option value="USD_BANK_TRANSFER_MANUAL">{t('adminWallets.wdrChannel.USD_BANK_TRANSFER_MANUAL')}</option>
                          <option value="USD_MOBILE_MONEY_MANUAL">{t('adminWallets.wdrChannel.USD_MOBILE_MONEY_MANUAL')}</option>
                        </select>
                      <input
                        type="text"
                        placeholder={t('adminWallets.extTxPlaceholder')}
                        value={wdrExtRefs[w.id] || ''}
                        onChange={(e) => setWdrExtRefs((p) => ({ ...p, [w.id]: e.target.value }))}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                      />
                      <input
                        type="text"
                        placeholder={t('adminWallets.evidRefPlaceholder')}
                        value={wdrEvidRefs[w.id] || ''}
                        onChange={(e) => setWdrEvidRefs((p) => ({ ...p, [w.id]: e.target.value }))}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                      />
                      <input
                        type="text"
                        placeholder={t('adminWallets.transferNotesPlaceholder')}
                        value={wdrNotes[w.id] || ''}
                        onChange={(e) => setWdrNotes((p) => ({ ...p, [w.id]: e.target.value }))}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                      />
                      <div className="md:col-span-4 flex flex-wrap gap-2">
                        <button
                          onClick={() => handleWithdrawalDecision(w.id, 'START_PROCESSING')}
                          disabled={busy || w.wallet_status === 'FROZEN'}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold disabled:opacity-40"
                        >
                          {t('adminWallets.recordProcessingBtn')}
                        </button>
                        <button
                          onClick={() => handleWithdrawalDecision(w.id, 'MARK_FAILED')}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-lg bg-red-900 hover:bg-red-800 text-white font-bold"
                        >
                          {t('adminWallets.markFailedBtn')}
                        </button>
                      </div>
                    </div>
                    )
                  )}

                  {(w.status === 'PROCESSING' || w.status === 'RECONCILIATION_REQUIRED') && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/70">
                      <input
                        type="text"
                        placeholder={t('adminWallets.reconInputPlaceholder')}
                        value={wdrNotes[w.id] || ''}
                        onChange={(e) => setWdrNotes((p) => ({ ...p, [w.id]: e.target.value }))}
                        className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                      />
                      {isSelfProcessor ? (
                        <span className="px-3 py-1.5 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                          {t('adminWallets.dualLockSettlement')}
                        </span>
                      ) : (
                        <button
                          onClick={() => handleWithdrawalDecision(w.id, 'CONFIRM_SETTLEMENT')}
                          disabled={busy || w.wallet_status === 'FROZEN'}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-40"
                        >
                          {t('adminWallets.settleWithdrawalBtn')}
                        </button>
                      )}
                      {w.status === 'PROCESSING' && (
                        <button
                          onClick={() => handleWithdrawalDecision(w.id, 'FLAG_RECONCILIATION')}
                          disabled={busy}
                          className="px-3 py-1.5 rounded-lg bg-purple-700 hover:bg-purple-600 text-white font-bold"
                        >
                          {t('adminWallets.flagReconBtn')}
                        </button>
                      )}
                      <button
                        onClick={() => handleWithdrawalDecision(w.id, 'MARK_FAILED')}
                        disabled={busy}
                        className="px-3 py-1.5 rounded-lg bg-red-900 hover:bg-red-800 text-white font-bold"
                      >
                        {t('adminWallets.markFailedBtn')}
                      </button>
                    </div>
                  )}

                  {(w.status === 'COMPLETED' || w.status === 'REVERSAL_RECONCILIATION_REQUIRED') &&
                    isOperationalCurrency(w.currency || 'USD') && (
                      <div className="pt-2 border-t border-slate-800/70 space-y-2">
                        <div className="text-[11px] font-semibold flex flex-wrap items-center justify-between gap-2">
                          <span className={w.status === 'REVERSAL_RECONCILIATION_REQUIRED' ? 'text-orange-300' : 'text-purple-300'}>
                            {w.status === 'REVERSAL_RECONCILIATION_REQUIRED'
                              ? t('adminWallets.reversalReconRequiredTitle')
                              : t('adminWallets.reversalSectionTitle')}
                          </span>
                          {w.reversal_reconciliation_notes && (
                            <span className="text-[10px] text-orange-200 font-normal">
                              {w.reversal_reconciliation_notes}
                            </span>
                          )}
                        </div>
                        {w.user_id === currentUser.id || (w.verified_by && w.verified_by === currentUser.id) ? (
                          <div className="px-3 py-1.5 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                            {t('adminWallets.reversalSelfLock')}
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                              <input
                                type="text"
                                placeholder={t('adminWallets.reversalRefPlaceholder')}
                                value={wdrRevRefs[w.id] || ''}
                                onChange={(e) => setWdrRevRefs((p) => ({ ...p, [w.id]: e.target.value }))}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                              />
                              <input
                                type="text"
                                placeholder={t('adminWallets.reversalEvidRefPlaceholder')}
                                value={wdrRevEvidRefs[w.id] || ''}
                                onChange={(e) => setWdrRevEvidRefs((p) => ({ ...p, [w.id]: e.target.value }))}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs font-mono"
                              />
                              <label className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 text-xs cursor-pointer flex items-center justify-between gap-2 truncate">
                                <span className="truncate">
                                  {wdrRevFiles[w.id]?.fileName
                                    ? t('adminWallets.reversalFileSelected', { name: wdrRevFiles[w.id]?.fileName || '' })
                                    : t('adminWallets.reversalFileLabel')}
                                </span>
                                <input
                                  type="file"
                                  accept="image/png,image/jpeg,image/webp,application/pdf"
                                  onChange={(e) =>
                                    handleWithdrawalReversalFileChange(w.id, e.target.files?.[0] || null)
                                  }
                                  className="hidden"
                                />
                              </label>
                            </div>
                            <div className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 border border-slate-800 text-[11px] text-slate-300">
                              {t('adminWallets.reversalManualReviewNotice')}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="text"
                                placeholder={t('adminWallets.reversalReasonPlaceholder')}
                                value={wdrNotes[w.id] || ''}
                                onChange={(e) => setWdrNotes((p) => ({ ...p, [w.id]: e.target.value }))}
                                className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                              />
                              <button
                                onClick={() => handleWithdrawalDecision(w.id, 'SUBMIT_PAYOUT_REVERSAL')}
                                disabled={busy}
                                className="px-3 py-1.5 rounded-lg bg-purple-700 hover:bg-purple-600 text-white font-bold flex items-center gap-1"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>{t('adminWallets.reversalBtn')}</span>
                              </button>
                              {w.status === 'COMPLETED' && (
                                <button
                                  onClick={() => handleWithdrawalDecision(w.id, 'FLAG_REVERSAL_RECONCILIATION')}
                                  disabled={busy}
                                  className="px-3 py-1.5 rounded-lg bg-orange-700 hover:bg-orange-600 text-white font-bold"
                                >
                                  {t('adminWallets.reversalFlagReconBtn')}
                                </button>
                              )}
                              {w.status === 'REVERSAL_RECONCILIATION_REQUIRED' &&
                                w.reversal_submitted_by !== currentUser.id && (
                                  <button
                                    onClick={() => handleWithdrawalDecision(w.id, 'RESOLVE_REVERSAL_KEEP_COMPLETED')}
                                    disabled={busy}
                                    className="px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white font-bold"
                                  >
                                    {t('adminWallets.reversalKeepCompletedBtn')}
                                  </button>
                                )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                  {w.status === 'REVERSAL_PENDING' && isOperationalCurrency(w.currency || 'USD') && (
                    <div className="pt-2 border-t border-slate-800/70 space-y-2">
                      <div className="text-[11px] text-purple-300 font-semibold">
                        {t('adminWallets.reversalPendingTitle')}
                      </div>
                      <div className="text-[11px] font-mono text-slate-300">
                        {t('adminWallets.reversalMetaDetails', {
                          revRef: w.reversal_external_reference || '—',
                          evidRef: w.reversal_evidence_reference || '—',
                          source: w.reversal_evidence_source ? tStatus(w.reversal_evidence_source) : '—',
                        })}
                      </div>
                      <div className="px-2.5 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] text-amber-200">
                        {w.reversal_verification_mode === 'UNVERIFIED_PROVIDER_CLAIM' ||
                        (w.reversal_evidence_source === 'PROVIDER_CONFIRMED_EVIDENCE' &&
                          !w.reversal_provider_api_confirmed)
                          ? t('adminWallets.reversalUnverifiedProviderWarning')
                          : w.reversal_provider_api_confirmed
                            ? t('adminWallets.reversalProviderApiModeBadge')
                            : t('adminWallets.reversalManualModeBadge')}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {w.has_reversal_evidence && (
                          <button
                            type="button"
                            onClick={() => handleOpenReversalEvidence(w)}
                            disabled={busy}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 font-semibold flex items-center gap-1"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>{t('adminWallets.reversalViewEvidenceBtn')}</span>
                          </button>
                        )}
                        <input
                          type="text"
                          placeholder={t('adminWallets.reversalReasonPlaceholder')}
                          value={wdrNotes[w.id] || ''}
                          onChange={(e) => setWdrNotes((p) => ({ ...p, [w.id]: e.target.value }))}
                          className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-xs"
                        />
                        {w.reversal_submitted_by === currentUser.id || w.user_id === currentUser.id ? (
                          <span className="px-3 py-1.5 rounded-lg bg-red-950/60 border border-red-800 text-red-200 text-[11px] font-semibold">
                            {t('adminWallets.reversalDualControlLock')}
                          </span>
                        ) : (
                          <>
                            <button
                              onClick={() => handleWithdrawalDecision(w.id, 'VERIFY_PAYOUT_REVERSAL')}
                              disabled={
                                busy ||
                                (w.reversal_evidence_source === 'PROVIDER_CONFIRMED_EVIDENCE' &&
                                  !w.reversal_provider_api_confirmed)
                              }
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 disabled:opacity-40"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>{t('adminWallets.reversalVerifyBtn')}</span>
                            </button>
                            <button
                              onClick={() => handleWithdrawalDecision(w.id, 'REJECT_PAYOUT_REVERSAL')}
                              disabled={busy}
                              className="px-3 py-1.5 rounded-lg bg-orange-700 hover:bg-orange-600 text-white font-bold"
                            >
                              {t('adminWallets.reversalRejectReconBtn')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {withdrawals.length === 0 && (
              <div className="py-8 text-center text-xs text-slate-500">{t('adminWallets.noWithdrawals')}</div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 4: PLATFORM-WIDE LEDGER & CSV EXPORT */}
      {subTab === 'LEDGER' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display">
                {t('adminWallets.ledgerTitle', { count: ledgerTotal })}
              </h3>
              <p className="text-xs text-slate-400">
                {t('adminWallets.ledgerSub')}
              </p>
            </div>
            <button
              onClick={() =>
                api
                  .exportAdminWalletLedgerCsv({
                    fromDate: ledgerFilterFrom || undefined,
                    toDate: ledgerFilterTo || undefined,
                    category: ledgerFilterCat,
                  })
                  .catch((err) => onBanner({ type: 'error', text: err.message }))
              }
              className="px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-xs font-bold flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('adminWallets.exportCsvBtn')}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs">
            <input
              type="text"
              placeholder={t('adminWallets.ledgerSearchPlaceholder')}
              value={ledgerFilterQ}
              onChange={(e) => setLedgerFilterQ(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
            <select
              value={ledgerFilterCat}
              onChange={(e) => setLedgerFilterCat(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            >
              <option value="ALL">{t('adminWallets.catAll')}</option>
              <option value="TASK_REWARD">{t('adminWallets.catTaskReward')}</option>
              <option value="REFUND">{t('adminWallets.catRefund')}</option>
              <option value="PROMOTIONAL_CREDIT">{t('adminWallets.catPromoCredit')}</option>
              <option value="PAYMENT_CORRECTION">{t('adminWallets.catCorrection')}</option>
              <option value="WITHDRAWAL_REQUEST">{t('adminWallets.catWithdrawal')}</option>
              <option value="COMPENSATING_REVERSAL">{t('adminWallets.catReversal')}</option>
            </select>
            <select
              value={ledgerFilterDir}
              onChange={(e) => setLedgerFilterDir(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            >
              <option value="ALL">{t('adminWallets.dirAll')}</option>
              <option value="CREDIT">{t('adminWallets.dirCredit')}</option>
              <option value="DEBIT">{t('adminWallets.dirDebit')}</option>
              <option value="NEUTRAL">{t('adminWallets.dirNeutral')}</option>
            </select>
            <input
              type="date"
              value={ledgerFilterFrom}
              onChange={(e) => setLedgerFilterFrom(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
            <input
              type="date"
              value={ledgerFilterTo}
              onChange={(e) => setLedgerFilterTo(e.target.value)}
              className="px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
            <button
              onClick={() => loadLedger(1)}
              className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-semibold"
            >
              {t('adminWallets.applyFiltersBtn')}
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2">{t('adminWallets.colDate')}</th>
                  <th className="py-2">{t('adminWallets.colMember')}</th>
                  <th className="py-2">{t('adminWallets.colTxRef')}</th>
                  <th className="py-2">{t('adminWallets.colType')}</th>
                  <th className="py-2">{t('adminWallets.colDescription')}</th>
                  <th className="py-2 text-right">{t('adminWallets.colAmount')}</th>
                  <th className="py-2 text-right">{t('adminWallets.colBalAfter')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono">
                {ledgerEntries.map((e) => (
                  <tr key={e.id}>
                    <td className="py-2.5 text-[10px] text-slate-400 whitespace-nowrap">
                      {formatDateTime(e.created_at)}
                    </td>
                    <td className="py-2.5 text-[11px] text-slate-200 font-sans">{e.member_email}</td>
                    <td className="py-2.5 text-[11px] text-amber-300">{e.transaction_reference || e.id.slice(0, 12)}</td>
                    <td className="py-2.5 text-[10px] text-slate-300">{tStatus(e.transaction_type)}</td>
                    <td className="py-2.5 font-sans text-slate-300 max-w-xs truncate">{e.description}</td>
                    <td className="py-2.5 text-right font-bold text-white whitespace-nowrap">
                      {formatMoney(Number(e.amount), e.currency || 'USD')}
                    </td>
                    <td className="py-2.5 text-right text-amber-300 whitespace-nowrap">
                      {formatMoney(Number(e.balance_after), e.currency || 'USD')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {ledgerTotalPages > 1 && (
            <div className="flex items-center justify-between pt-2 text-xs text-slate-400">
              <span>
                {t('adminWallets.pageOf', { page: ledgerPage, totalPages: ledgerTotalPages })}
              </span>
              <div className="flex gap-2">
                <button
                  disabled={ledgerPage <= 1}
                  onClick={() => loadLedger(ledgerPage - 1)}
                  className="px-3 py-1 rounded bg-slate-800 text-white disabled:opacity-40"
                >
                  {t('common.previous')}
                </button>
                <button
                  disabled={ledgerPage >= ledgerTotalPages}
                  onClick={() => loadLedger(ledgerPage + 1)}
                  className="px-3 py-1 rounded bg-slate-800 text-white disabled:opacity-40"
                >
                  {t('common.next')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* VIEW 5: SYSTEM LEDGER RECONCILIATION AUDIT */}
      {subTab === 'RECONCILIATION' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <span>{t('adminWallets.reconTitle')}</span>
              </h3>
              <p className="text-xs text-slate-400">
                {t('adminWallets.reconSub')}
              </p>
            </div>
            <button onClick={loadReconciliation} className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white" title={t('common.refresh')}>
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>

          {reconciliationReport && (
            <>
              <div
                className={`p-4 rounded-xl border text-xs flex items-center justify-between ${
                  reconciliationReport.isSystemBalanced
                    ? 'bg-emerald-950/40 border-emerald-800 text-emerald-200'
                    : 'bg-red-950/40 border-red-800 text-red-200'
                }`}
              >
                <span className="font-bold">
                  {reconciliationReport.isSystemBalanced
                    ? t('adminWallets.reconAllBalanced', { count: reconciliationReport.totalWalletsChecked })
                    : t('adminWallets.reconDiscrepancyFound', { count: reconciliationReport.discrepancyCount })}
                </span>
                <span className="font-mono text-[11px]">{formatDateTime(reconciliationReport.generatedAt)}</span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400 text-[11px] font-sans">
                      <th className="py-2">{t('adminWallets.colMember')}</th>
                      <th className="py-2">{t('common.status')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColComputed')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColStoredAvail')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColStoredPromo')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColReserved')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColPaid')}</th>
                      <th className="py-2 text-center">{t('adminWallets.reconColEvents')}</th>
                      <th className="py-2 text-right">{t('adminWallets.reconColDiff')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {reconciliationReport.wallets.map((w: any) => (
                      <React.Fragment key={w.walletId}>
                        <tr>
                          <td className="py-2.5 font-sans text-slate-200">
                            {w.email} <span className="text-[10px] font-mono text-slate-400">({w.currency || 'USD'})</span>
                          </td>
                          <td className="py-2.5 text-[10px]">{tStatus(w.status)}</td>
                          <td className="py-2.5 text-right text-slate-300">
                            {formatMoney(Number(w.computedAvailableBalance), w.currency || 'USD')}
                          </td>
                          <td className="py-2.5 text-right text-amber-300">
                            {formatMoney(Number(w.availableBalance), w.currency || 'USD')}
                          </td>
                          <td className="py-2.5 text-right text-purple-300">
                            {formatMoney(Number(w.promotionalBalance), w.currency || 'USD')}
                          </td>
                          <td className="py-2.5 text-right text-sky-300">
                            {formatMoney(Number(w.computedReservedBalance ?? 0), w.currency || 'USD')} / {formatMoney(Number(w.reservedPayoutBalance ?? 0), w.currency || 'USD')}
                          </td>
                          <td className="py-2.5 text-right text-emerald-300">
                            {formatMoney(Number(w.computedPaidEarnings ?? 0), w.currency || 'USD')} / {formatMoney(Number(w.totalPaidEarnings ?? 0), w.currency || 'USD')}
                          </td>
                          <td className="py-2.5 text-center text-[11px]">
                            <span className={w.withdrawalEventsOk !== false ? 'text-emerald-400' : 'text-red-400'}>
                              {w.withdrawalEventsOk !== false ? '✓' : '✕'}
                            </span>
                          </td>
                          <td
                            className={`py-2.5 text-right font-bold ${
                              w.isBalanced ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            {w.isBalanced && w.discrepancy === 0 ? `${formatMoney(0, w.currency || 'USD')} ✓` : formatMoney(w.discrepancy, w.currency || 'USD')}
                          </td>
                        </tr>
                        {Array.isArray(w.discrepancies) && w.discrepancies.length > 0 && (
                          <tr className="bg-red-950/20">
                            <td colSpan={9} className="px-3 py-2 text-[11px] font-sans text-red-300">
                              <span className="font-bold mr-1">{t('adminWallets.reconDiscrepancyDetails')}</span>
                              {w.discrepancies.join(' | ')}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* VIEW 6: TREASURY RECONCILIATION (ACTUAL CASH VS LIABILITIES) */}
      {subTab === 'TREASURY' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-400" />
                <span>{t('adminWallets.treasuryTitle')}</span>
              </h3>
              <p className="text-xs text-slate-400">{t('adminWallets.treasurySub')}</p>
            </div>
            <button
              onClick={loadTreasury}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t('adminWallets.treasuryRefreshBtn')}</span>
            </button>
          </div>

          {treasuryReport && (
            <>
              <div
                className={`p-4 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
                  treasuryReport.reconciliationStatus.isTreasuryReconciled
                    ? 'bg-emerald-950/40 border-emerald-800 text-emerald-200'
                    : 'bg-red-950/40 border-red-800 text-red-200'
                }`}
              >
                <span className="font-bold">
                  {treasuryReport.reconciliationStatus.isTreasuryReconciled
                    ? t('adminWallets.treasuryBalancedBanner', {
                        wallets: treasuryReport.reconciliationStatus.walletLedgerCheckedCount,
                      })
                    : t('adminWallets.treasuryGapBanner', {
                        count: treasuryReport.reconciliationStatus.unexplainedDifferenceCount,
                        amount: formatMoney(treasuryReport.reconciliationStatus.unexplainedDifferenceAbsTotalUsd, 'USD'),
                      })}
                </span>
                <span className="font-mono text-[11px]">{formatDateTime(treasuryReport.generatedAt)}</span>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 text-xs">
                {/* 1. ACTUAL EXTERNAL CASH HELD */}
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-2.5">
                  <div className="font-bold text-amber-300 text-sm">{t('adminWallets.treasuryActualCashTitle')}</div>
                  <div className="p-3 rounded-lg bg-slate-950/70 border border-amber-500/30 flex items-center justify-between">
                    <span className="font-semibold text-slate-200">{t('adminWallets.treasuryNetCashHeld')}</span>
                    <span className="font-mono text-base font-extrabold text-amber-300">
                      {formatMoney(treasuryReport.actualCashHeld.netActualCashHeldUsd, 'USD')}
                    </span>
                  </div>
                  <div className="space-y-1.5 font-mono text-[11px] pt-1">
                    <div className="flex justify-between text-slate-200 font-semibold">
                      <span className="font-sans">{t('adminWallets.treasuryInflowsTotal')}</span>
                      <span className="text-emerald-400">+{formatMoney(treasuryReport.actualCashHeld.externalCashInflowsUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryMemberDepositsApproved', { count: treasuryReport.actualCashHeld.memberManualDepositsApprovedCount })}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.memberManualDepositsApprovedUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-500 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryMemberDepositsPending', { count: treasuryReport.actualCashHeld.memberManualDepositsPendingCount })}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.memberManualDepositsPendingUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryClientDeposits')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.clientDepositsSuccessfulUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryCompanyFunded')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.companyFundsNetFundedUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryMembershipExternal')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.membershipExternalRevenueUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryAdminDirectExternal')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.adminDirectExternalFundingUsd, 'USD')}</span>
                    </div>

                    <div className="flex justify-between text-slate-200 font-semibold pt-2 border-t border-slate-800">
                      <span className="font-sans">{t('adminWallets.treasuryOutflowsTotal')}</span>
                      <span className="text-red-300">-{formatMoney(treasuryReport.actualCashHeld.externalCashOutflowsUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasurySettledManualPayouts')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.settledManualWithdrawalsUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400 pl-2">
                      <span className="font-sans">{t('adminWallets.treasurySettledBatchPayouts')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.settledBatchPayoutsUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-purple-300 pl-2">
                      <span className="font-sans">{t('adminWallets.treasuryReversedPayouts')}</span>
                      <span>{formatMoney(treasuryReport.actualCashHeld.reversedWithdrawalsReturnedUsd, 'USD')}</span>
                    </div>
                  </div>
                </div>

                {/* 2. CUSTOMER LIABILITIES & RESERVES */}
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-2.5">
                  <div className="font-bold text-sky-300 text-sm">{t('adminWallets.treasuryLiabilitiesTitle')}</div>
                  <div className="p-3 rounded-lg bg-slate-950/70 border border-sky-500/30 flex items-center justify-between">
                    <span className="font-semibold text-slate-200">{t('adminWallets.treasuryCustomerLiabilities')}</span>
                    <span className="font-mono text-base font-extrabold text-sky-300">
                      {formatMoney(treasuryReport.liabilitiesAndReserves.totalCustomerAndClientLiabilitiesUsd, 'USD')}
                    </span>
                  </div>
                  <div className="space-y-1.5 font-mono text-[11px] pt-1">
                    <div className="flex justify-between text-slate-300">
                      <span className="font-sans">{t('adminWallets.treasuryMemberAvailable', { count: treasuryReport.liabilitiesAndReserves.memberWalletCount })}</span>
                      <span className="text-amber-300">{formatMoney(treasuryReport.liabilitiesAndReserves.memberAvailableUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400">
                      <span className="font-sans">{t('adminWallets.treasuryMemberPromo')}</span>
                      <span className="text-purple-300">{formatMoney(treasuryReport.liabilitiesAndReserves.memberPromotionalUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400">
                      <span className="font-sans">{t('adminWallets.treasuryMemberReserved')}</span>
                      <span className="text-sky-300">{formatMoney(treasuryReport.liabilitiesAndReserves.memberReservedPayoutUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400">
                      <span className="font-sans">{t('adminWallets.treasuryMemberPending')}</span>
                      <span>{formatMoney(treasuryReport.liabilitiesAndReserves.memberPendingTaskObligationsUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-300 pt-2 border-t border-slate-800">
                      <span className="font-sans">{t('adminWallets.treasuryClientEscrow')}</span>
                      <span>{formatMoney(treasuryReport.liabilitiesAndReserves.clientTotalEscrowLiabilitiesUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-300">
                      <span className="font-sans">{t('adminWallets.treasuryCompanyReserve')}</span>
                      <span>{formatMoney(treasuryReport.liabilitiesAndReserves.companyTotalReservesUsd, 'USD')}</span>
                    </div>
                    <div className="flex justify-between text-slate-400">
                      <span className="font-sans">{t('adminWallets.treasuryReferralReserve')}</span>
                      <span>{formatMoney(treasuryReport.liabilitiesAndReserves.referralMarketingTotalReserveUsd, 'USD')}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 3. UNEXPLAINED DIFFERENCES & LEGACY SUMMARY */}
              <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-white text-sm">{t('adminWallets.treasuryUnexplainedTitle')}</span>
                  <span className="font-mono text-[11px] text-slate-300">
                    {t('adminWallets.treasuryCashCoverageLine', {
                      excess: formatMoney(treasuryReport.reconciliationStatus.cashMinusCustomerAndClientLiabilitiesUsd, 'USD'),
                      vsAll: formatMoney(treasuryReport.reconciliationStatus.cashMinusAllLiabilitiesAndReservesUsd, 'USD'),
                    })}
                  </span>
                </div>
                {treasuryReport.reconciliationStatus.unexplainedDifferences.length === 0 ? (
                  <div className="text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>{t('adminWallets.treasuryNoUnexplained')}</span>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {treasuryReport.reconciliationStatus.unexplainedDifferences.map((diff, idx) => (
                      <div key={idx} className="p-2.5 rounded-lg bg-red-950/40 border border-red-800 text-red-200 flex items-center justify-between gap-3">
                        <div>
                          <span className="font-mono font-bold mr-2">{diff.code}</span>
                          <span>{diff.description}</span>
                        </div>
                        <span className="font-mono font-bold">{formatMoney(diff.amount, 'USD')}</span>
                      </div>
                    ))}
                  </div>
                )}

                {treasuryReport.legacyCurrenciesSummary.length > 0 && (
                  <div className="pt-3 border-t border-slate-800 space-y-1">
                    <div className="text-[11px] font-semibold text-amber-300">{t('adminWallets.treasuryLegacyTitle')}</div>
                    <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-300">
                      {treasuryReport.legacyCurrenciesSummary.map((row) => (
                        <span key={row.currency} className="px-2.5 py-1 rounded bg-slate-950 border border-slate-800">
                          {row.currency}: {row.wallet_count} wallets · Avail {formatMoney(row.available_balance, row.currency)}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* FREEZE / UNFREEZE MODAL */}
      {freezeModalMode && selectedDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleFreezeToggleSubmit}
            className="w-full max-w-md rounded-2xl bg-[#101827] border border-slate-700 p-6 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white font-display">
                {freezeModalMode === 'FREEZE' ? t('adminWallets.freezeModalTitle') : t('adminWallets.unfreezeModalTitle')}
              </h3>
              <button type="button" onClick={() => setFreezeModalMode(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-slate-300">
              {freezeModalMode === 'FREEZE'
                ? t('adminWallets.freezeModalDesc')
                : t('adminWallets.unfreezeModalDesc')}
            </p>
            <textarea
              required
              minLength={5}
              rows={3}
              value={freezeReason}
              onChange={(e) => setFreezeReason(e.target.value)}
              placeholder={t('adminWallets.freezePlaceholder')}
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFreezeModalMode(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 font-semibold"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className={`px-4 py-2 rounded-lg font-bold text-white ${
                  freezeModalMode === 'FREEZE' ? 'bg-red-600 hover:bg-red-500' : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                {busy
                  ? t('adminWallets.processingBtn')
                  : freezeModalMode === 'FREEZE'
                    ? t('adminWallets.confirmFreezeBtn')
                    : t('adminWallets.confirmUnfreezeBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* COMPENSATING REVERSAL MODAL */}
      {reverseTargetTx && selectedDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={handleConfirmReverse}
            className="w-full max-w-md rounded-2xl bg-[#101827] border border-slate-700 p-6 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white font-display">{t('adminWallets.reverseModalTitle')}</h3>
              <button type="button" onClick={() => setReverseTargetTx(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-1 font-mono text-[11px]">
              <div className="text-amber-300">{reverseTargetTx.transaction_reference || reverseTargetTx.id}</div>
              <div className="text-slate-300">
                {t('adminWallets.reverseMeta', {
                  type: tStatus(reverseTargetTx.transaction_type),
                  amount: formatMoney(Number(reverseTargetTx.amount), reverseTargetTx.currency || selectedDetail.wallet.currency || 'USD'),
                })}
              </div>
              <div className="text-slate-400 font-sans">{reverseTargetTx.description}</div>
            </div>
            <p className="text-slate-400">
              {t('adminWallets.reverseModalDesc')}
            </p>
            <textarea
              required
              minLength={5}
              rows={3}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder={t('adminWallets.reversePlaceholder')}
              className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReverseTargetTx(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 font-semibold"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white font-bold"
              >
                {busy ? t('adminWallets.submittingBtn') : t('adminWallets.submitReverseBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ADMIN DEPOSIT EVIDENCE AUTHENTICATED MODAL */}
      {adminEvidencePreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-[#101827] border border-slate-700 p-5 space-y-4 text-xs shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-bold text-white font-display">{adminEvidencePreview.title}</h3>
              <button onClick={closeAdminEvidenceModal} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-950 border border-slate-800 overflow-hidden max-h-[70vh] flex items-center justify-center">
              {adminEvidencePreview.mimeType.includes('pdf') ? (
                <iframe
                  title={adminEvidencePreview.title}
                  src={adminEvidencePreview.objectUrl}
                  className="w-full h-[65vh]"
                />
              ) : (
                <img
                  src={adminEvidencePreview.objectUrl}
                  alt={adminEvidencePreview.title}
                  className="max-h-[65vh] w-auto object-contain"
                />
              )}
            </div>
            <div className="flex justify-end">
              <button
                onClick={closeAdminEvidenceModal}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-semibold"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
