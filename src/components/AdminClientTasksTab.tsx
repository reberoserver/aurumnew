import React, { useState, useEffect } from 'react';
import { AdminClientTaskStats, ClientFundingTransaction, ClientTask, TaskApprovalEvent } from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Eye,
  RefreshCw,
  ShieldAlert,
  FileText,
  Clock,
  Send,
} from 'lucide-react';

interface AdminClientTasksTabProps {
  onBanner: (msg: { type: 'success' | 'error'; text: string }) => void;
  onStatsUpdated?: (pendingCount: number) => void;
}

export const AdminClientTasksTab: React.FC<AdminClientTasksTabProps> = ({ onBanner, onStatsUpdated }) => {
  const { t, language, formatMoney, formatNumber, formatDateTime, tStatus } = useLanguage();
  const [tasks, setTasks] = useState<ClientTask[]>([]);
  const [stats, setStats] = useState<AdminClientTaskStats | null>(null);
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);

  // Selected Inspection Modal
  const [selectedDetail, setSelectedDetail] = useState<{
    task: ClientTask;
    events: TaskApprovalEvent[];
    fundingTransactions: ClientFundingTransaction[];
  } | null>(null);

  const [reviewNotes, setReviewNotes] = useState('');
  const [publishImmediately, setPublishImmediately] = useState(true);

  useEffect(() => {
    loadTasks();
  }, [filterStatus, language]);

  const loadTasks = async () => {
    setLoading(true);
    try {
      const res = await api.getAdminClientTasks(filterStatus === 'ALL' ? undefined : filterStatus);
      setTasks(res.tasks);
      setStats(res.stats);
      onStatsUpdated?.(res.stats.pendingApprovals);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminClientTasks.loadError') });
    } finally {
      setLoading(false);
    }
  };

  const openTaskDetail = async (taskId: string) => {
    setActionLoading(true);
    try {
      const detail = await api.getAdminClientTaskDetail(taskId);
      setSelectedDetail(detail);
      setReviewNotes('');
      setPublishImmediately(true);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('adminClientTasks.detailError') });
    } finally {
      setActionLoading(false);
    }
  };

  const handleDecision = async (action: 'APPROVE' | 'PUBLISH' | 'REJECT' | 'REQUEST_CHANGES' | 'SUSPEND' | 'REACTIVATE' | 'CANCEL') => {
    if (!selectedDetail) return;
    if (['REJECT', 'REQUEST_CHANGES', 'SUSPEND', 'CANCEL'].includes(action) && reviewNotes.trim().length < 5) {
      onBanner({ type: 'error', text: t('adminClientTasks.notesMinError') });
      return;
    }

    setActionLoading(true);
    try {
      const res = await api.decideAdminClientTask(selectedDetail.task.id, {
        action,
        notes: reviewNotes.trim() || undefined,
        reason: reviewNotes.trim() || undefined,
        publishImmediately,
      });
      const taskCur = selectedDetail.task.currency || 'USD';
      onBanner({
        type: 'success',
        text:
          res.releasedAmount && res.releasedAmount > 0
            ? t('adminClientTasks.releasedNotice', {
                message: res.message,
                amount: formatMoney(res.releasedAmount, taskCur),
              })
            : res.message,
      });
      await loadTasks();
      await openTaskDetail(selectedDetail.task.id);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const badgeClass = (status?: string) => {
    switch (status) {
      case 'PUBLISHED':
      case 'APPROVED':
      case 'ACTIVE':
      case 'VERIFIED':
      case 'RESERVED':
        return 'bg-emerald-950 text-emerald-300 border-emerald-800';
      case 'PENDING_APPROVAL':
      case 'FUNDED':
      case 'PENDING':
        return 'bg-amber-950 text-amber-300 border-amber-800';
      case 'CHANGES_REQUESTED':
        return 'bg-sky-950 text-sky-300 border-sky-800';
      case 'REJECTED':
      case 'SUSPENDED':
      case 'CANCELLED':
        return 'bg-red-950 text-red-300 border-red-800';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI STRIP */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiPending')}</div>
          <div className="text-2xl font-extrabold text-amber-300 font-mono">{formatNumber(stats?.pendingApprovals ?? 0)}</div>
        </div>
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiApproved')}</div>
          <div className="text-2xl font-extrabold text-emerald-400 font-mono">{formatNumber(stats?.approved ?? 0)}</div>
        </div>
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiRejected')}</div>
          <div className="text-2xl font-extrabold text-red-400 font-mono">{formatNumber(stats?.rejected ?? 0)}</div>
        </div>
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiReserved')}</div>
          <div className="text-sm font-extrabold text-white font-mono">
            {(() => {
              const byCur = tasks.reduce<Record<string, number>>((acc, task) => {
                const c = task.currency || 'USD';
                acc[c] = (acc[c] || 0) + Number(task.budget_summary?.remaining_budget ?? 0);
                return acc;
              }, {});
              const curs = Object.keys(byCur).sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
              return curs.length > 0
                ? curs.map((c) => formatMoney(byCur[c], c)).join(' · ')
                : formatMoney(stats?.totalReservedClientFundingRwf ?? 0, 'USD');
            })()}
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiActive')}</div>
          <div className="text-2xl font-extrabold text-sky-300 font-mono">{formatNumber(stats?.activeClientTasks ?? 0)}</div>
        </div>
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('adminClientTasks.kpiSuspended')}</div>
          <div className="text-2xl font-extrabold text-rose-400 font-mono">{formatNumber(stats?.suspendedTasks ?? 0)}</div>
        </div>
      </div>

      {/* FILTER BAR & QUEUE TABLE */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-white font-display">{t('adminClientTasks.title')}</h2>
            <p className="text-xs text-slate-400">{t('adminClientTasks.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                ['ALL', t('adminClientTasks.filterAll')],
                ['PENDING_APPROVAL', t('adminClientTasks.filterPending')],
                ['APPROVED', t('adminClientTasks.filterApprovedUnpub')],
                ['ACTIVE', t('adminClientTasks.filterActive')],
                ['CHANGES_REQUESTED', t('adminClientTasks.filterChanges')],
                ['REJECTED', t('adminClientTasks.filterRejected')],
                ['SUSPENDED', t('adminClientTasks.filterSuspended')],
              ] as Array<[string, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                onClick={() => setFilterStatus(val)}
                className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                  filterStatus === val
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'bg-slate-900 text-slate-400 hover:text-white border border-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
            <button
              onClick={loadTasks}
              className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl"
              title={t('adminClientTasks.refreshTitle')}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {loading ? (
          <div className="py-10 text-center text-xs text-slate-400">{t('adminClientTasks.loading')}</div>
        ) : tasks.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">{t('adminClientTasks.empty')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                  <th className="py-2.5">{t('adminClientTasks.colTaskCategory')}</th>
                  <th className="py-2.5">{t('adminClientTasks.colClient')}</th>
                  <th className="py-2.5 text-right">{t('adminClientTasks.colBudget')}</th>
                  <th className="py-2.5">{t('adminClientTasks.colWorkflow')}</th>
                  <th className="py-2.5">{t('adminClientTasks.colFunding')}</th>
                  <th className="py-2.5 text-right">{t('adminClientTasks.colGovernance')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {tasks.map((taskItem) => (
                  <tr key={taskItem.id} className="hover:bg-slate-900/40">
                    <td className="py-3 pr-3">
                      <div className="font-semibold text-white">{taskItem.title}</div>
                      <div className="text-[11px] text-amber-400">
                        {t('adminClientTasks.slotsMeta', {
                          category: taskItem.category_name || '',
                          reward: formatMoney(Number(taskItem.reward_amount), taskItem.currency || 'USD'),
                          slots: taskItem.max_assignments,
                        })}
                      </div>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="text-slate-200 font-medium">{taskItem.client_business_name}</div>
                      <div className="text-[10px] text-slate-400">
                        {tStatus(taskItem.client_account_status)} / {tStatus(taskItem.client_verification_status)}
                      </div>
                    </td>
                    <td className="py-3 text-right font-mono font-bold text-amber-300">
                      {formatMoney(Number(taskItem.total_budget), taskItem.currency || 'USD')}
                    </td>
                    <td className="py-3">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(taskItem.status)}`}>
                        {tStatus(taskItem.status)}
                      </span>
                    </td>
                    <td className="py-3">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(taskItem.funding_status)}`}>
                        {tStatus(taskItem.funding_status)}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      <button
                        onClick={() => openTaskDetail(taskItem.id)}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white inline-flex items-center gap-1"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>{t('adminClientTasks.inspectDecideBtn')}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* INSPECTION & GOVERNANCE MODAL */}
      {selectedDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-4xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-5 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between border-b border-slate-800 pb-3">
              <div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-amber-400 font-semibold">{selectedDetail.task.category_name}</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(selectedDetail.task.status)}`}>
                    {tStatus(selectedDetail.task.status)}
                  </span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(selectedDetail.task.funding_status)}`}>
                    {t('adminClientTasks.modalFundingBadge', { status: tStatus(selectedDetail.task.funding_status) })}
                  </span>
                </div>
                <h3 className="text-lg font-bold text-white font-display mt-1">{selectedDetail.task.title}</h3>
                <div className="text-[11px] font-mono text-slate-400">
                  {t('adminClientTasks.modalMeta', {
                    id: selectedDetail.task.id,
                    country: selectedDetail.task.country_eligibility,
                  })}
                </div>
              </div>
              <button onClick={() => setSelectedDetail(null)} className="text-slate-400 hover:text-white font-bold">
                ✕
              </button>
            </div>

            {/* Client Compliance & Reserved Budget Verification */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1.5">
                <div className="text-[10px] uppercase text-slate-400 font-semibold">{t('adminClientTasks.clientVerifTitle')}</div>
                <div className="font-bold text-white">{selectedDetail.task.client_business_name}</div>
                <div className="text-slate-300">
                  {selectedDetail.task.client_contact_person} · {selectedDetail.task.client_email}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(selectedDetail.task.client_account_status)}`}>
                    {t('adminClientTasks.accountBadge', { status: tStatus(selectedDetail.task.client_account_status) })}
                  </span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(selectedDetail.task.client_verification_status)}`}>
                    {t('adminClientTasks.verifBadge', { status: tStatus(selectedDetail.task.client_verification_status) })}
                  </span>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 space-y-1.5 font-mono">
                <div className="text-[10px] uppercase text-slate-400 font-semibold font-sans">{t('adminClientTasks.budgetCheckTitle')}</div>
                <div className="flex justify-between">
                  <span className="text-slate-400">{t('adminClientTasks.rewardSlots')}</span>
                  <span className="text-white">
                    {formatMoney(Number(selectedDetail.task.reward_amount), selectedDetail.task.currency || 'USD')} × {formatNumber(selectedDetail.task.max_assignments)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">{t('adminClientTasks.totalCommitted')}</span>
                  <span className="text-amber-300 font-bold">
                    {formatMoney(Number(selectedDetail.task.total_budget), selectedDetail.task.currency || 'USD')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">{t('adminClientTasks.remainingReserved')}</span>
                  <span className="text-emerald-300 font-bold">
                    {formatMoney(Number(selectedDetail.task.budget_summary.remaining_budget), selectedDetail.task.currency || 'USD')}
                  </span>
                </div>
              </div>
            </div>

            {/* Full Task Content */}
            <div className="space-y-3 text-xs">
              <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('adminClientTasks.sectionDesc')}</div>
                <p className="text-slate-200 whitespace-pre-line">{selectedDetail.task.description}</p>
              </div>
              <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('adminClientTasks.sectionInstr')}</div>
                <p className="text-slate-200 whitespace-pre-line">{selectedDetail.task.instructions}</p>
                {selectedDetail.task.required_qualifications && (
                  <div className="mt-2 text-[11px] text-slate-400">
                    <strong>{t('adminClientTasks.reqQuals')}</strong> {selectedDetail.task.required_qualifications}
                  </div>
                )}
              </div>
              <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('adminClientTasks.sectionEvidence')}</div>
                <p className="text-slate-200 whitespace-pre-line">{selectedDetail.task.evidence_requirements}</p>
              </div>
              {selectedDetail.task.attachments && selectedDetail.task.attachments.length > 0 && (
                <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1">
                  <div className="text-[10px] uppercase text-slate-400 font-semibold">{t('adminClientTasks.sectionAttachments')}</div>
                  {selectedDetail.task.attachments.map((att) => (
                    <div key={att.id} className="font-mono text-[11px] text-amber-300">
                      {att.name} ({att.mimeType}) — {att.url}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* GOVERNANCE CONTROLS */}
            <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-700 space-y-4">
              <div className="text-xs font-bold text-white flex items-center gap-1.5">
                <FileText className="w-4 h-4 text-amber-400" />
                <span>{t('adminClientTasks.govDecisionTitle')}</span>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-300 mb-1">
                  {t('adminClientTasks.reviewNotesLabel')}
                </label>
                <textarea
                  rows={2}
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  placeholder={t('adminClientTasks.reviewNotesPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              {selectedDetail.task.status === 'PENDING_APPROVAL' && (
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={publishImmediately}
                    onChange={(e) => setPublishImmediately(e.target.checked)}
                    className="rounded border-slate-600 bg-slate-900 text-amber-500"
                  />
                  <span>{t('adminClientTasks.publishNowCheck')}</span>
                </label>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                {selectedDetail.task.status === 'PENDING_APPROVAL' && (
                  <button
                    onClick={() => handleDecision('APPROVE')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{publishImmediately ? t('adminClientTasks.approvePublishBtn') : t('adminClientTasks.approveOnlyBtn')}</span>
                  </button>
                )}

                {selectedDetail.task.status === 'APPROVED' && (
                  <button
                    onClick={() => handleDecision('PUBLISH')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.publishApprovedBtn')}</span>
                  </button>
                )}

                {['PENDING_APPROVAL', 'APPROVED'].includes(selectedDetail.task.status) && (
                  <button
                    onClick={() => handleDecision('REQUEST_CHANGES')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-sky-900/80 hover:bg-sky-800 border border-sky-700 text-xs font-semibold text-sky-200 flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.requestChangesBtn')}</span>
                  </button>
                )}

                {['PENDING_APPROVAL', 'APPROVED', 'FUNDED', 'CHANGES_REQUESTED'].includes(selectedDetail.task.status) && (
                  <button
                    onClick={() => handleDecision('REJECT')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-red-900/80 hover:bg-red-800 border border-red-700 text-xs font-semibold text-red-200 flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.rejectBtn')}</span>
                  </button>
                )}

                {['PENDING_APPROVAL', 'APPROVED', 'PUBLISHED', 'IN_PROGRESS'].includes(selectedDetail.task.status) && (
                  <button
                    onClick={() => handleDecision('SUSPEND')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-amber-950/80 hover:bg-amber-900 border border-amber-700 text-xs font-semibold text-amber-200 flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <ShieldAlert className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.suspendBtn')}</span>
                  </button>
                )}

                {selectedDetail.task.status === 'SUSPENDED' && (
                  <button
                    onClick={() => handleDecision('REACTIVATE')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.reactivateBtn')}</span>
                  </button>
                )}

                {['SUSPENDED', 'PUBLISHED', 'IN_PROGRESS', 'APPROVED', 'PENDING_APPROVAL', 'FUNDED', 'CHANGES_REQUESTED'].includes(
                  selectedDetail.task.status
                ) && (
                  <button
                    onClick={() => handleDecision('CANCEL')}
                    disabled={actionLoading}
                    className="px-4 py-2 rounded-xl bg-red-950/80 hover:bg-red-900 border border-red-800 text-xs font-semibold text-red-200 flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    <span>{t('adminClientTasks.cancelBtn')}</span>
                  </button>
                )}
              </div>
            </div>

            {/* APPROVAL AUDIT TRAIL */}
            <div className="space-y-2">
              <div className="text-xs font-bold text-white flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('adminClientTasks.auditTrailTitle')}</span>
              </div>
              <div className="space-y-1.5 max-h-44 overflow-y-auto">
                {selectedDetail.events.map((evt) => (
                  <div key={evt.id} className="p-2.5 rounded-lg bg-slate-900/60 border border-slate-800 text-xs flex justify-between gap-3">
                    <div>
                      <div className="font-semibold text-amber-300">
                        {evt.event_type} ({evt.previous_status ? tStatus(evt.previous_status) : '—'} → {tStatus(evt.new_status)})
                      </div>
                      {evt.notes && <div className="text-[11px] text-slate-300">{evt.notes}</div>}
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 shrink-0 text-right">
                      <div>{evt.actor_email || evt.actor_role || '—'}</div>
                      <div>{formatDateTime(evt.created_at)}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
