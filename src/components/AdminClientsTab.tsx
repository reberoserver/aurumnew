import React, { useState, useEffect } from 'react';
import {
  ExternalClient,
  ClientFundingAccount,
  ClientDeposit,
  ClientFundingTransaction,
  ClientFundingReconciliation,
} from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { dollarsToCents, isOperationalCurrency } from '../config/market.ts';
import {
  Building2,
  Eye,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';

interface AdminClientsTabProps {
  onBanner: (msg: { type: 'success' | 'error'; text: string }) => void;
}

export const AdminClientsTab: React.FC<AdminClientsTabProps> = ({ onBanner }) => {
  const { t, language, formatMoney, formatNumber, formatDateTime, tStatus, tTxType } = useLanguage();
  const [clients, setClients] = useState<ExternalClient[]>([]);
  const [overview, setOverview] = useState<{
    summary: {
      clientAccountsCount: number;
      totalVerifiedDepositsRwf: number;
      totalAvailableBalanceRwf: number;
      totalReservedBudgetRwf: number;
      totalSpentBudgetRwf: number;
      totalRefundedFundsRwf: number;
      discrepancyCount: number;
    };
    discrepancies: ClientFundingReconciliation[];
    recentDeposits: ClientDeposit[];
    recentTransactions: ClientFundingTransaction[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);

  // Inspection modal state
  const [selectedDetail, setSelectedDetail] = useState<{
    client: ExternalClient;
    fundingAccount: ClientFundingAccount;
    deposits: ClientDeposit[];
    transactions: ClientFundingTransaction[];
    reconciliation: ClientFundingReconciliation;
  } | null>(null);

  // Verification / adjustment inputs inside modal
  const [reviewNotes, setReviewNotes] = useState('');
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  useEffect(() => {
    loadData();
  }, [language]);

  const loadData = async () => {
    setLoading(true);
    try {
      const [clientsRes, overviewRes] = await Promise.all([
        api.getAdminClients(),
        api.getAdminClientFundingOverview(),
      ]);
      setClients(clientsRes.clients);
      setOverview(overviewRes);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminClients.loadError') });
    } finally {
      setLoading(false);
    }
  };

  const openClientDetail = async (clientId: string) => {
    setActionLoading(true);
    try {
      const detail = await api.getAdminClientDetail(clientId);
      setSelectedDetail(detail);
      setReviewNotes(detail.client.verification_notes || '');
      setAdjustAmount('');
      setAdjustReason('');
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminClients.detailError') });
    } finally {
      setActionLoading(false);
    }
  };

  const handleVerificationAction = async (
    clientId: string,
    action: 'APPROVE' | 'REJECT' | 'SUSPEND' | 'REACTIVATE',
    customNotes?: string
  ) => {
    setActionLoading(true);
    try {
      const res = await api.updateClientVerification(clientId, action, customNotes ?? reviewNotes);
      onBanner({ type: 'success', text: res.message });
      await loadData();
      if (selectedDetail && selectedDetail.client.id === clientId) {
        await openClientDetail(clientId);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleAdjustFunding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail) return;
    const adjCur = (selectedDetail.fundingAccount.currency || selectedDetail.client.funding_currency || 'USD').toUpperCase();
    if (!isOperationalCurrency(adjCur)) {
      onBanner({ type: 'error', text: t('wallet.legacyReadOnlyNotice', { currency: adjCur }) });
      return;
    }
    const centsAmt = dollarsToCents(Number(adjustAmount));
    if (!Number.isSafeInteger(centsAmt) || centsAmt === 0) {
      onBanner({ type: 'error', text: t('adminClients.invalidAdjError', { currency: 'USD' }) });
      return;
    }

    setActionLoading(true);
    try {
      await api.adjustClientFunding(selectedDetail.client.id, centsAmt, adjustReason);
      onBanner({
        type: 'success',
        text: t('adminClients.adjSuccess', {
          amount: formatMoney(centsAmt, 'USD'),
          name: selectedDetail.client.business_name,
        }),
      });
      setAdjustAmount('');
      setAdjustReason('');
      await loadData();
      await openClientDetail(selectedDetail.client.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const badgeClass = (status: string) => {
    switch (status) {
      case 'ACTIVE':
      case 'VERIFIED':
      case 'SUCCESSFUL':
      case 'COMPLETED':
        return 'bg-emerald-950 text-emerald-300 border-emerald-800';
      case 'PENDING_VERIFICATION':
      case 'PENDING':
        return 'bg-amber-950 text-amber-300 border-amber-800';
      default:
        return 'bg-red-950 text-red-300 border-red-800';
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI STRIP (SEGREGATED BY CURRENCY) */}
      {(() => {
        const pools = clients.reduce<Record<string, { deposits: number; avail: number; reserved: number }>>((acc, c) => {
          const cur = c.funding_currency || 'USD';
          if (!acc[cur]) acc[cur] = { deposits: 0, avail: 0, reserved: 0 };
          acc[cur].deposits += Number(c.total_verified_deposits || 0);
          acc[cur].avail += Number(c.available_balance || 0);
          acc[cur].reserved += Number(c.reserved_task_budget || 0);
          return acc;
        }, {});
        const curs = Object.keys(pools).sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
        const fmt = (key: 'deposits' | 'avail' | 'reserved', fallback: number) =>
          curs.length > 0
            ? curs.map((c) => formatMoney(pools[c][key], c)).join(' · ')
            : formatMoney(fallback, 'USD');

        return (
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
              <div className="text-xs text-slate-400">{t('adminClients.kpiClients')}</div>
              <div className="text-2xl font-extrabold text-white font-mono tabular-nums">
                {formatNumber(overview?.summary.clientAccountsCount ?? clients.length)}
              </div>
              <div className="text-[11px] text-amber-400">
                {t('adminClients.kpiPendingCount', {
                  count: clients.filter((c) => c.account_status === 'PENDING_VERIFICATION').length,
                })}
              </div>
            </div>

            <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
              <div className="text-xs text-slate-400">{t('adminClients.kpiDeposits')}</div>
              <div className="text-base sm:text-lg font-extrabold text-emerald-400 font-mono tabular-nums">
                {fmt('deposits', overview?.summary.totalVerifiedDepositsRwf ?? 0)}
              </div>
              <div className="text-[11px] text-slate-400">{t('adminClients.kpiDepositsSub')}</div>
            </div>

            <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
              <div className="text-xs text-slate-400">{t('adminClients.kpiAvailable')}</div>
              <div className="text-base sm:text-lg font-extrabold text-white font-mono tabular-nums">
                {fmt('avail', overview?.summary.totalAvailableBalanceRwf ?? 0)}
              </div>
              <div className="text-[11px] text-slate-400">{t('adminClients.kpiAvailableSub')}</div>
            </div>

            <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
              <div className="text-xs text-slate-400">{t('adminClients.kpiReserved')}</div>
              <div className="text-base sm:text-lg font-extrabold text-amber-300 font-mono tabular-nums">
                {fmt('reserved', overview?.summary.totalReservedBudgetRwf ?? 0)}
              </div>
              <div className="text-[11px] text-slate-400">{t('adminClients.kpiReservedSub')}</div>
            </div>

            <div className="p-5 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
              <div className="text-xs text-slate-400">{t('adminClients.kpiRecon')}</div>
              <div
                className={`text-2xl font-extrabold font-mono tabular-nums ${
                  (overview?.summary.discrepancyCount ?? 0) === 0 ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {formatNumber(overview?.summary.discrepancyCount ?? 0)}
              </div>
              <div className="text-[11px] text-slate-400">{t('adminClients.kpiReconSub')}</div>
            </div>
          </div>
        );
      })()}

      {/* CLIENT ACCOUNTS TABLE */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-white font-display flex items-center gap-2">
              <Building2 className="w-4 h-4 text-amber-400" />
              <span>{t('adminClients.title')}</span>
            </h2>
            <p className="text-xs text-slate-400">{t('adminClients.subtitle')}</p>
          </div>
          <button
            onClick={loadData}
            className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-lg"
            title={t('adminClients.refreshTitle')}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {clients.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-400">{t('adminClients.empty')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2.5">{t('adminClients.colBusiness')}</th>
                  <th className="py-2.5">{t('adminClients.colContact')}</th>
                  <th className="py-2.5">{t('adminClients.colStatusVerif')}</th>
                  <th className="py-2.5 text-right">{t('adminClients.colDeposits')}</th>
                  <th className="py-2.5 text-right">{t('adminClients.colAvailable')}</th>
                  <th className="py-2.5 text-center">{t('adminClients.colLedger')}</th>
                  <th className="py-2.5 text-right">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {clients.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-900/40">
                    <td className="py-3">
                      <div className="font-semibold text-white">{c.business_name}</div>
                      <div className="text-[11px] text-slate-400 font-mono">{c.country} · {c.id}</div>
                    </td>
                    <td className="py-3 text-[11px] text-slate-300">
                      <div>{c.contact_person}</div>
                      <div className="font-mono text-slate-400">{c.email}</div>
                    </td>
                    <td className="py-3 space-x-1.5">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(c.account_status)}`}>
                        {tStatus(c.account_status)}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(c.verification_status)}`}>
                        {tStatus(c.verification_status)}
                      </span>
                    </td>
                    <td className="py-3 text-right font-mono text-slate-200">
                      {formatMoney(Number(c.total_verified_deposits || 0), c.funding_currency || 'USD')}
                    </td>
                    <td className="py-3 text-right font-mono font-bold text-emerald-400">
                      {formatMoney(Number(c.available_balance || 0), c.funding_currency || 'USD')}
                    </td>
                    <td className="py-3 text-center">
                      {c.isLedgerBalanced !== false ? (
                        <span className="text-emerald-400 text-[11px] font-semibold">{tStatus('BALANCED')}</span>
                      ) : (
                        <span className="text-red-400 text-[11px] font-bold">{tStatus('DISCREPANCY')}</span>
                      )}
                    </td>
                    <td className="py-3 text-right space-x-1.5 whitespace-nowrap">
                      {c.account_status === 'PENDING_VERIFICATION' && (
                        <>
                          <button
                            onClick={() => handleVerificationAction(c.id, 'APPROVE', 'Verified by AURUM Admin')}
                            disabled={actionLoading}
                            className="px-2.5 py-1 text-[11px] bg-emerald-950 hover:bg-emerald-900 text-emerald-300 border border-emerald-700 rounded"
                          >
                            {t('adminClients.approveBtn')}
                          </button>
                          <button
                            onClick={() => handleVerificationAction(c.id, 'REJECT', 'Compliance review declined')}
                            disabled={actionLoading}
                            className="px-2.5 py-1 text-[11px] bg-red-950 hover:bg-red-900 text-red-300 border border-red-800 rounded"
                          >
                            {t('adminClients.rejectBtn')}
                          </button>
                        </>
                      )}
                      {c.account_status === 'ACTIVE' && (
                        <button
                          onClick={() => handleVerificationAction(c.id, 'SUSPEND', 'Administrative hold')}
                          disabled={actionLoading}
                          className="px-2.5 py-1 text-[11px] bg-slate-800 hover:bg-red-950 text-slate-300 hover:text-red-300 rounded"
                        >
                          {t('adminClients.suspendBtn')}
                        </button>
                      )}
                      {c.account_status === 'SUSPENDED' && (
                        <button
                          onClick={() => handleVerificationAction(c.id, 'REACTIVATE', 'Compliance hold lifted')}
                          disabled={actionLoading}
                          className="px-2.5 py-1 text-[11px] bg-emerald-950 text-emerald-300 border border-emerald-700 rounded"
                        >
                          {t('adminClients.reactivateBtn')}
                        </button>
                      )}
                      <button
                        onClick={() => openClientDetail(c.id)}
                        className="px-2.5 py-1 text-[11px] bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 rounded inline-flex items-center gap-1"
                      >
                        <Eye className="w-3 h-3" />
                        <span>{t('adminClients.inspectBtn')}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* RECENT VERIFIED CLIENT DEPOSITS */}
      {overview && overview.recentDeposits.length > 0 && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          <h3 className="text-sm font-bold text-white font-display">{t('adminClients.recentDepositsTitle')}</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2">{t('adminClients.colBusiness')}</th>
                  <th className="py-2">{t('common.reference')}</th>
                  <th className="py-2">{t('adminClients.colTracking')}</th>
                  <th className="py-2 text-right">{t('common.amount')}</th>
                  <th className="py-2">{t('common.status')}</th>
                  <th className="py-2">{t('adminClients.colVerifiedAt')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono text-[11px]">
                {overview.recentDeposits.slice(0, 10).map((d) => (
                  <tr key={d.id}>
                    <td className="py-2.5 font-sans font-semibold text-white">{d.business_name}</td>
                    <td className="py-2.5 text-slate-300">{d.transaction_reference}</td>
                    <td className="py-2.5 text-slate-400">{d.provider_reference || '—'}</td>
                    <td className="py-2.5 text-right font-bold text-amber-300">
                      {formatMoney(Number(d.amount), d.currency || 'USD')}
                    </td>
                    <td className="py-2.5 font-sans">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(d.status)}`}>
                        {tStatus(d.status)}
                      </span>
                    </td>
                    <td className="py-2.5 text-slate-400">{d.verified_at ? formatDateTime(d.verified_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* CLIENT INSPECTION & AUDITED ADJUSTMENT MODAL */}
      {selectedDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-4xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-6 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-lg font-bold text-white font-display">{selectedDetail.client.business_name}</h3>
                <div className="text-xs text-slate-400">
                  {selectedDetail.client.contact_person} · {selectedDetail.client.email} · {selectedDetail.client.phone_number}
                </div>
              </div>
              <button onClick={() => setSelectedDetail(null)} className="text-slate-400 hover:text-white text-sm font-bold">
                ✕
              </button>
            </div>

            {(() => {
              const modalCur = selectedDetail.fundingAccount.currency || selectedDetail.client.funding_currency || 'USD';
              return (
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs font-mono">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">
                      {t('adminClients.modalAvailable', { currency: modalCur })}
                    </div>
                    <div className="text-sm font-bold text-emerald-400">
                      {formatMoney(selectedDetail.fundingAccount.available_balance, modalCur)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminClients.modalDeposits')}</div>
                    <div className="text-sm font-bold text-white">
                      {formatMoney(selectedDetail.fundingAccount.total_verified_deposits, modalCur)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminClients.modalReserved')}</div>
                    <div className="text-sm font-bold text-amber-300">
                      {formatMoney(selectedDetail.fundingAccount.reserved_task_budget, modalCur)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminClients.modalSpent')}</div>
                    <div className="text-sm font-bold text-slate-200">
                      {formatMoney(selectedDetail.fundingAccount.spent_task_budget, modalCur)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <div className="text-[10px] text-slate-400 font-sans">{t('adminClients.modalLedgerCheck')}</div>
                    <div className={`text-sm font-bold ${selectedDetail.reconciliation.isBalanced ? 'text-emerald-400' : 'text-red-400'}`}>
                      {selectedDetail.reconciliation.isBalanced ? tStatus('BALANCED') : tStatus('DISCREPANCY')}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Verification Controls */}
            <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
              <div className="text-xs font-bold text-white">{t('adminClients.verifSectionTitle')}</div>
              <p className="text-xs text-slate-400">{selectedDetail.client.business_description}</p>
              <input
                type="text"
                value={reviewNotes}
                onChange={(e) => setReviewNotes(e.target.value)}
                placeholder={t('adminClients.verifNotesPlaceholder')}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => handleVerificationAction(selectedDetail.client.id, 'APPROVE')}
                  disabled={actionLoading}
                  className="px-3 py-1.5 text-xs font-bold bg-emerald-700 hover:bg-emerald-600 text-white rounded-lg"
                >
                  {t('adminClients.approveActivateBtn')}
                </button>
                <button
                  onClick={() => handleVerificationAction(selectedDetail.client.id, 'REJECT')}
                  disabled={actionLoading}
                  className="px-3 py-1.5 text-xs font-bold bg-red-800 hover:bg-red-700 text-white rounded-lg"
                >
                  {t('adminClients.rejectVerifBtn')}
                </button>
                <button
                  onClick={() => handleVerificationAction(selectedDetail.client.id, 'SUSPEND')}
                  disabled={actionLoading}
                  className="px-3 py-1.5 text-xs font-bold bg-slate-700 hover:bg-slate-600 text-white rounded-lg"
                >
                  {t('adminClients.suspendAccountBtn')}
                </button>
                <button
                  onClick={() => handleVerificationAction(selectedDetail.client.id, 'REACTIVATE')}
                  disabled={actionLoading}
                  className="px-3 py-1.5 text-xs font-bold bg-amber-600 hover:bg-amber-500 text-amber-950 rounded-lg"
                >
                  {t('adminClients.reactivateBtn')}
                </button>
              </div>
            </div>

            {/* Audited Balance Adjustment */}
            {(() => {
              const adjCur = (selectedDetail.fundingAccount.currency || selectedDetail.client.funding_currency || 'USD').toUpperCase();
              const isUsdAccount = isOperationalCurrency(adjCur);
              return (
                <form onSubmit={handleAdjustFunding} className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-3">
                  <div className="text-xs font-bold text-white flex items-center gap-1.5">
                    <SlidersHorizontal className="w-3.5 h-3.5 text-amber-400" />
                    <span>{t('adminClients.adjSectionTitle')}</span>
                  </div>
                  {!isUsdAccount ? (
                    <div className="p-3 rounded-lg bg-amber-950/40 border border-amber-800/60 text-xs text-amber-200">
                      {t('wallet.legacyReadOnlyNotice', { currency: adjCur })}
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <input
                          type="number"
                          step="0.01"
                          required
                          value={adjustAmount}
                          onChange={(e) => setAdjustAmount(e.target.value)}
                          placeholder={t('adminClients.adjAmountPlaceholder', {
                            currency: 'USD',
                          })}
                          className="px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs font-mono text-white focus:outline-none focus:border-amber-400"
                        />
                        <input
                          type="text"
                          required
                          value={adjustReason}
                          onChange={(e) => setAdjustReason(e.target.value)}
                          placeholder={t('adminClients.adjReasonPlaceholder')}
                          className="sm:col-span-2 px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-xs text-white focus:outline-none focus:border-amber-400"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={actionLoading}
                        className="px-4 py-2 text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 rounded-lg"
                      >
                        {t('adminClients.adjSubmitBtn')}
                      </button>
                    </>
                  )}
                </form>
              );
            })()}

            {/* Ledger Transactions */}
            <div className="space-y-2">
              <div className="text-xs font-bold text-white">
                {t('adminClients.ledgerTitle', { count: selectedDetail.transactions.length })}
              </div>
              <div className="max-h-48 overflow-y-auto border border-slate-800 rounded-xl divide-y divide-slate-800/60 text-[11px] font-mono">
                {selectedDetail.transactions.length === 0 ? (
                  <div className="p-4 text-center text-slate-400 font-sans">{t('adminClients.ledgerEmpty')}</div>
                ) : (
                  selectedDetail.transactions.map((tx) => {
                    const txCur = tx.currency || selectedDetail.fundingAccount.currency || 'USD';
                    return (
                      <div key={tx.id} className="p-3 flex items-center justify-between gap-3">
                        <div>
                          <span className="font-sans font-semibold text-amber-300">{tTxType(tx.transaction_type)}</span>{' '}
                          <span className="text-slate-400">({tx.transaction_reference})</span>
                          {tx.reason && <div className="font-sans text-slate-400">{tx.reason}</div>}
                        </div>
                        <div className="text-right">
                          <div className="text-white font-bold">
                            {formatMoney(Number(tx.amount), txCur)}
                          </div>
                          <div className="text-slate-400">
                            {formatMoney(Number(tx.balance_before), txCur)} → {formatMoney(Number(tx.balance_after), txCur)}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
