import React, { useState, useEffect } from 'react';
import {
  ClientFundingAccount,
  ClientTask,
  ClientTasksSummary,
  ExternalClient,
  TaskApprovalEvent,
  TaskAttachment,
  TaskCategory,
} from '../types.ts';
import { api } from '../api.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import {
  MARKET_CONFIG,
  MAX_TASK_REWARD_USD_CENTS,
  MIN_TASK_REWARD_USD_CENTS,
  centsToDollarsNumber,
  dollarsToCents,
} from '../config/market.ts';
import {
  Plus,
  Edit3,
  Send,
  Lock,
  Trash2,
  Paperclip,
  Calculator,
  Clock,
  FileText,
  RefreshCw,
  Eye,
  AlertTriangle,
} from 'lucide-react';

interface ClientTasksSectionProps {
  client: ExternalClient;
  fundingAccount: ClientFundingAccount | null;
  isClientApproved: boolean;
  onFundingUpdated: () => Promise<void> | void;
  onGoToDeposit: () => void;
  onBanner: (msg: { type: 'success' | 'error' | 'info'; text: string }) => void;
}

type TaskSubTab = 'ALL' | 'CREATE' | 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE_PUBLISHED' | 'REJECTED_OR_CHANGES';

const ALLOWED_MIME_OPTIONS = [
  { value: 'application/pdf', label: 'PDF (.pdf)' },
  { value: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word (.docx)' },
  { value: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel (.xlsx)' },
  { value: 'text/csv', label: 'CSV (.csv)' },
  { value: 'text/plain', label: 'TXT (.txt)' },
  { value: 'image/png', label: 'PNG (.png)' },
  { value: 'image/jpeg', label: 'JPEG (.jpg)' },
  { value: 'image/webp', label: 'WebP (.webp)' },
];

export const ClientTasksSection: React.FC<ClientTasksSectionProps> = ({
  client,
  fundingAccount,
  isClientApproved,
  onFundingUpdated,
  onGoToDeposit,
  onBanner,
}) => {
  const { t, language, formatMoney, formatNumber, formatDateTime, tStatus } = useLanguage();
  const clientCurrency = String(fundingAccount?.currency || client.funding_currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
  const [subTab, setSubTab] = useState<TaskSubTab>('ALL');
  const [tasks, setTasks] = useState<ClientTask[]>([]);
  const [summary, setSummary] = useState<ClientTasksSummary | null>(null);
  const [categories, setCategories] = useState<TaskCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);

  // Create / Edit Task Form State (rewardDollars stored in USD dollars UI -> converted to USD cents on submit)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [categoryId, setCategoryId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [requiredQualifications, setRequiredQualifications] = useState('');
  const [countryEligibility, setCountryEligibility] = useState(client.country || MARKET_CONFIG.countryNameEn);
  const [rewardDollars, setRewardDollars] = useState<number>(3);
  const [maxAssignments, setMaxAssignments] = useState<number>(20);
  const [estimatedMinutes, setEstimatedMinutes] = useState<number>(20);
  const [deadlineHours, setDeadlineHours] = useState<number>(72);
  const [evidenceRequirements, setEvidenceRequirements] = useState('');
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);

  // Attachment draft inputs
  const [attName, setAttName] = useState('');
  const [attUrl, setAttUrl] = useState('');
  const [attMime, setAttMime] = useState('application/pdf');

  // Inspect Modal & Cancel Confirmation Modal
  const [inspectDetail, setInspectDetail] = useState<{
    task: ClientTask;
    events: TaskApprovalEvent[];
  } | null>(null);
  const [cancelConfirmTask, setCancelConfirmTask] = useState<ClientTask | null>(null);

  useEffect(() => {
    loadTasksAndCategories();
  }, [subTab, language]);

  const loadTasksAndCategories = async () => {
    if (subTab === 'CREATE') {
      try {
        const cRes = await api.getCategories();
        setCategories(cRes.categories);
        if (cRes.categories.length > 0 && !categoryId) setCategoryId(cRes.categories[0].id);
      } catch {
        // ignore
      }
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const [tRes, cRes] = await Promise.all([
        api.getClientTasks(subTab === 'ALL' ? undefined : subTab),
        api.getCategories(),
      ]);
      setTasks(tRes.tasks);
      setSummary(tRes.summary);
      setCategories(cRes.categories);
      if (cRes.categories.length > 0 && !categoryId) {
        setCategoryId(cRes.categories[0].id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('clientTasks.loadingList') });
    } finally {
      setLoading(false);
    }
  };

  const resetForm = () => {
    setEditingTaskId(null);
    setTitle('');
    setDescription('');
    setInstructions('');
    setRequiredQualifications('');
    setCountryEligibility(client.country || MARKET_CONFIG.countryNameEn);
    setRewardDollars(3);
    setMaxAssignments(20);
    setEstimatedMinutes(20);
    setDeadlineHours(72);
    setEvidenceRequirements('');
    setAttachments([]);
    if (categories.length > 0) setCategoryId(categories[0].id);
  };

  const openEditTask = (task: ClientTask) => {
    setEditingTaskId(task.id);
    setCategoryId(task.category_id);
    setTitle(task.title);
    setDescription(task.description);
    setInstructions(task.instructions);
    setRequiredQualifications(task.required_qualifications || '');
    setCountryEligibility(task.country_eligibility || MARKET_CONFIG.countryNameEn);
    setRewardDollars(centsToDollarsNumber(Number(task.reward_amount)));
    setMaxAssignments(Number(task.max_assignments));
    setEstimatedMinutes(Number(task.estimated_minutes || 20));
    setDeadlineHours(Number(task.deadline_hours || 48));
    setEvidenceRequirements(task.evidence_requirements);
    setAttachments(task.attachments || []);
    setSubTab('CREATE');
  };

  const openInspectModal = async (taskId: string) => {
    setActionLoading(true);
    try {
      const detail = await api.getClientTaskDetail(taskId);
      setInspectDetail(detail);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleAddAttachment = () => {
    if (!attName.trim() || !attUrl.trim()) {
      onBanner({ type: 'error', text: t('clientTasks.att.errMissing') });
      return;
    }
    if (attachments.length >= 5) {
      onBanner({ type: 'error', text: t('clientTasks.att.errMax') });
      return;
    }
    setAttachments([
      ...attachments,
      {
        id: `att_${Date.now()}`,
        name: attName.trim(),
        url: attUrl.trim(),
        mimeType: attMime,
        sizeBytes: 0,
      },
    ]);
    setAttName('');
    setAttUrl('');
  };

  const handleSaveTask = async (e: React.FormEvent, mode: 'DRAFT' | 'RESERVE_AND_SUBMIT') => {
    e.preventDefault();
    if (!isClientApproved) return;
    setActionLoading(true);
    try {
      const payload = {
        categoryId,
        title,
        description,
        instructions,
        requiredQualifications: requiredQualifications || undefined,
        countryEligibility,
        rewardAmount: dollarsToCents(rewardDollars),
        maxAssignments: Math.floor(Number(maxAssignments)),
        estimatedMinutes: Math.floor(Number(estimatedMinutes)),
        deadlineHours: Math.floor(Number(deadlineHours)),
        evidenceRequirements,
        attachments,
      };

      let savedTaskId = editingTaskId;
      if (editingTaskId) {
        const upd = await api.updateClientTask(editingTaskId, payload);
        savedTaskId = upd.task.id;
      } else {
        const crt = await api.createClientTask(payload);
        savedTaskId = crt.task.id;
      }

      if (mode === 'RESERVE_AND_SUBMIT' && savedTaskId) {
        const res = await api.submitClientTask(savedTaskId, { autoReserve: true });
        onBanner({ type: 'success', text: res.message });
        resetForm();
        setSubTab('PENDING_APPROVAL');
      } else {
        onBanner({
          type: 'success',
          text: editingTaskId ? t('clientTasks.updatedMsg') : t('clientTasks.draftSavedMsg'),
        });
        resetForm();
        setSubTab('ALL');
      }

      await onFundingUpdated();
      await loadTasksAndCategories();
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleReserveBudget = async (taskId: string) => {
    setActionLoading(true);
    try {
      const res = await api.allocateClientTaskBudget(taskId);
      onBanner({ type: 'success', text: res.message });
      await onFundingUpdated();
      await loadTasksAndCategories();
      if (inspectDetail?.task.id === taskId) {
        await openInspectModal(taskId);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const handleSubmitForApproval = async (taskId: string, autoReserve = false) => {
    setActionLoading(true);
    try {
      const res = await api.submitClientTask(taskId, { autoReserve });
      onBanner({ type: 'success', text: res.message });
      await onFundingUpdated();
      await loadTasksAndCategories();
      if (inspectDetail?.task.id === taskId) {
        await openInspectModal(taskId);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const executeCancelTask = async (task: ClientTask) => {
    setActionLoading(true);
    try {
      const res = await api.cancelClientTask(task.id, t('clientTasks.cancelReasonNote'));
      setCancelConfirmTask(null);
      onBanner({ type: 'success', text: res.message });
      await onFundingUpdated();
      await loadTasksAndCategories();
      if (inspectDetail?.task.id === task.id) {
        await openInspectModal(task.id);
      }
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setActionLoading(false);
    }
  };

  const rewardCents = Math.max(0, dollarsToCents(rewardDollars));
  const calculatedTotal = Math.max(0, rewardCents * Math.floor(Number(maxAssignments) || 0));
  const availableBal = Number(fundingAccount?.available_balance || 0);
  const shortfall = Math.max(0, calculatedTotal - availableBal);

  const badgeStyle = (status: string) => {
    switch (status) {
      case 'PUBLISHED':
      case 'APPROVED':
      case 'IN_PROGRESS':
      case 'COMPLETED':
      case 'RESERVED':
        return 'bg-emerald-950 text-emerald-300 border-emerald-800';
      case 'FUNDED':
      case 'PENDING_APPROVAL':
      case 'PARTIALLY_SPENT':
        return 'bg-amber-950 text-amber-300 border-amber-800';
      case 'CHANGES_REQUESTED':
        return 'bg-sky-950 text-sky-300 border-sky-800';
      case 'REJECTED':
      case 'SUSPENDED':
      case 'CANCELLED':
      case 'EXPIRED':
        return 'bg-red-950 text-red-300 border-red-800';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  };

  return (
    <div className="space-y-6">
      {/* TASK BUDGET & PERFORMANCE SUMMARY STRIP */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('clientTasks.kpi.available')}</div>
          <div className="text-xl font-extrabold text-emerald-400 font-mono tabular-nums">
            {formatMoney(availableBal, clientCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">{t('clientTasks.kpi.availableSub')}</div>
        </div>

        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('clientTasks.kpi.escrowed')}</div>
          <div className="text-xl font-extrabold text-amber-300 font-mono tabular-nums">
            {formatMoney(fundingAccount?.reserved_task_budget ?? 0, clientCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">
            {t('clientTasks.kpi.escrowedSub', {
              pending: formatNumber(summary?.pendingApprovalCount || 0),
              active: formatNumber(summary?.approvedPublishedCount || 0),
            })}
          </div>
        </div>

        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('clientTasks.kpi.disbursed')}</div>
          <div className="text-xl font-extrabold text-white font-mono tabular-nums">
            {formatMoney(summary?.totalDisbursedRwf ?? 0, clientCurrency)}
          </div>
          <div className="text-[10px] text-slate-400">{t('clientTasks.kpi.disbursedSub')}</div>
        </div>

        <div className="p-4 rounded-2xl bg-[#101827] border border-slate-800 space-y-1">
          <div className="text-[11px] text-slate-400">{t('clientTasks.kpi.attention')}</div>
          <div className="text-xl font-extrabold text-sky-300 font-mono tabular-nums">
            {formatNumber((summary?.draftCount || 0) + (summary?.changesOrRejectedCount || 0))}
          </div>
          <div className="text-[10px] text-slate-400">
            {t('clientTasks.kpi.attentionSub', {
              draft: formatNumber(summary?.draftCount || 0),
              feedback: formatNumber(summary?.changesOrRejectedCount || 0),
            })}
          </div>
        </div>
      </div>

      {/* SUB-NAVIGATION */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#101827] p-3 rounded-2xl border border-slate-800">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {(
            [
              ['ALL', t('clientTasks.subTab.ALL')],
              ['DRAFT', t('clientTasks.subTab.DRAFT')],
              ['PENDING_APPROVAL', t('clientTasks.subTab.PENDING_APPROVAL')],
              ['ACTIVE_PUBLISHED', t('clientTasks.subTab.ACTIVE_PUBLISHED')],
              ['REJECTED_OR_CHANGES', t('clientTasks.subTab.REJECTED_OR_CHANGES')],
            ] as Array<[TaskSubTab, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setSubTab(key)}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors ${
                subTab === key
                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                  : 'text-slate-400 hover:text-white hover:bg-slate-800/70'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => loadTasksAndCategories()}
            className="p-2 text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 rounded-xl"
            title={t('common.refresh')}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={() => {
              resetForm();
              setSubTab('CREATE');
            }}
            disabled={!isClientApproved}
            className="px-4 py-2 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md transition-all flex items-center gap-1.5 disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('clientTasks.newTaskBtn')}</span>
          </button>
        </div>
      </div>

      {/* CREATE / EDIT TASK VIEW */}
      {subTab === 'CREATE' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-6">
          <div className="flex items-center justify-between border-b border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-bold text-white font-display">
                {editingTaskId ? t('clientTasks.editTitle') : t('clientTasks.createTitle')}
              </h2>
              <p className="text-xs text-slate-400">
                {t('clientTasks.createSubtitle')}
              </p>
            </div>
            <button
              onClick={() => {
                resetForm();
                setSubTab('ALL');
              }}
              className="px-3 py-1.5 text-xs text-slate-300 bg-slate-800 hover:bg-slate-700 rounded-lg"
            >
              {t('clientTasks.backToList')}
            </button>
          </div>

          {!isClientApproved ? (
            <div className="p-5 rounded-xl bg-amber-950/40 border border-amber-700 text-xs text-amber-200 flex items-start gap-3">
              <Lock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                {t('clientTasks.lockedCreate')}
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => handleSaveTask(e, 'DRAFT')} className="space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.category')}</label>
                  <select
                    required
                    value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.geo')}</label>
                  <input
                    type="text"
                    required
                    value={countryEligibility}
                    onChange={(e) => setCountryEligibility(e.target.value)}
                    placeholder={t('clientTasks.field.geoPlaceholder')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.skills')}</label>
                  <input
                    type="text"
                    value={requiredQualifications}
                    onChange={(e) => setRequiredQualifications(e.target.value)}
                    placeholder={t('clientTasks.field.skillsPlaceholder')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.title')}</label>
                <input
                  type="text"
                  required
                  minLength={5}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('clientTasks.field.titlePlaceholder')}
                  className="w-full px-3.5 py-2.5 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.descMin')}</label>
                  <textarea
                    required
                    minLength={20}
                    rows={3}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('clientTasks.field.descPlaceholder')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.evMin')}</label>
                  <textarea
                    required
                    minLength={10}
                    rows={3}
                    value={evidenceRequirements}
                    onChange={(e) => setEvidenceRequirements(e.target.value)}
                    placeholder={t('clientTasks.field.evPlaceholder')}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.instMin')}</label>
                <textarea
                  required
                  minLength={20}
                  rows={4}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  placeholder={t('clientTasks.field.instPlaceholder')}
                  className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white"
                />
              </div>

              {/* Financial & Deadline Parameters */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    {t('clientTasks.field.reward', { currency: 'USD ($)' })}
                  </label>
                  <input
                    type="number"
                    required
                    min={centsToDollarsNumber(MIN_TASK_REWARD_USD_CENTS)}
                    max={centsToDollarsNumber(MAX_TASK_REWARD_USD_CENTS)}
                    step="0.01"
                    value={rewardDollars}
                    onChange={(e) => setRewardDollars(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.maxAssignments')}</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={50000}
                    step={1}
                    value={maxAssignments}
                    onChange={(e) => setMaxAssignments(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.estimatedMinutes')}</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={1440}
                    value={estimatedMinutes}
                    onChange={(e) => setEstimatedMinutes(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">{t('clientTasks.field.deadlineHours')}</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={8760}
                    value={deadlineHours}
                    onChange={(e) => setDeadlineHours(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-xl text-xs text-white font-mono"
                  />
                </div>
              </div>

              {/* LIVE TASK BUDGET CALCULATOR PANEL */}
              <div
                className={`p-4 rounded-xl border text-xs flex flex-col md:flex-row md:items-center justify-between gap-4 ${
                  shortfall > 0
                    ? 'bg-red-950/30 border-red-800/80 text-red-200'
                    : 'bg-emerald-950/30 border-emerald-800/80 text-emerald-200'
                }`}
              >
                <div className="space-y-1">
                  <div className="font-bold flex items-center gap-2">
                    <Calculator className="w-4 h-4 text-amber-400" />
                    <span>{t('clientTasks.calc.title')}</span>
                  </div>
                  <div className="font-mono text-[11px]">
                    {t('clientTasks.calc.formula', {
                      reward: formatMoney(rewardCents, 'USD'),
                      slots: formatNumber(Math.floor(Number(maxAssignments) || 0)),
                    })}
                    <strong className="text-white text-sm">
                      {t('clientTasks.calc.totalCommitted', { total: formatMoney(calculatedTotal, 'USD') })}
                    </strong>
                  </div>
                </div>
                <div className="text-right font-mono space-y-1">
                  <div className="text-[11px]">
                    {t('clientTasks.calc.availablePrepaid')} <strong className="text-white">{formatMoney(availableBal, clientCurrency)}</strong>
                  </div>
                  {shortfall > 0 ? (
                    <div className="flex items-center justify-end gap-2 text-red-300">
                      <span>{t('clientTasks.calc.shortfall', { amount: formatMoney(shortfall, clientCurrency) })}</span>
                      <button
                        type="button"
                        onClick={onGoToDeposit}
                        className="px-2.5 py-1 rounded bg-amber-500 text-amber-950 font-sans font-bold text-[10px]"
                      >
                        {t('client.depositPrepaidBtn')}
                      </button>
                    </div>
                  ) : (
                    <div className="text-emerald-300 text-[11px]">{t('clientTasks.calc.sufficient')}</div>
                  )}
                </div>
              </div>

              {/* PERMITTED ATTACHMENTS */}
              <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <Paperclip className="w-3.5 h-3.5 text-amber-400" />
                    <span>{t('clientTasks.att.title')}</span>
                  </div>
                  <span className="text-[10px] text-slate-400">{t('clientTasks.att.allowedTypes')}</span>
                </div>

                {attachments.length > 0 && (
                  <div className="space-y-1.5">
                    {attachments.map((att, idx) => (
                      <div
                        key={att.id || idx}
                        className="flex items-center justify-between px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800 text-xs"
                      >
                        <div className="truncate">
                          <span className="font-semibold text-white">{att.name}</span>{' '}
                          <span className="text-slate-400 font-mono text-[10px]">({att.mimeType})</span> —{' '}
                          <span className="text-amber-300 font-mono text-[10px]">{att.url}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setAttachments(attachments.filter((_, i) => i !== idx))}
                          className="text-red-400 hover:text-red-300 ml-2"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <input
                    type="text"
                    value={attName}
                    onChange={(e) => setAttName(e.target.value)}
                    placeholder={t('clientTasks.att.namePlaceholder')}
                    className="px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white"
                  />
                  <input
                    type="text"
                    value={attUrl}
                    onChange={(e) => setAttUrl(e.target.value)}
                    placeholder={t('clientTasks.att.urlPlaceholder')}
                    className="px-3 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-xs text-white sm:col-span-2"
                  />
                  <div className="flex gap-1.5">
                    <select
                      value={attMime}
                      onChange={(e) => setAttMime(e.target.value)}
                      className="flex-1 px-2 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-[11px] text-white"
                    >
                      {ALLOWED_MIME_OPTIONS.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={handleAddAttachment}
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-amber-300 rounded-lg text-xs font-semibold"
                    >
                      {t('clientTasks.att.addBtn')}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-800">
                <button
                  type="submit"
                  disabled={actionLoading}
                  className="px-5 py-2.5 text-xs font-semibold text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-xl disabled:opacity-50"
                >
                  {editingTaskId ? t('clientTasks.saveChangesBtn') : t('clientTasks.saveDraftBtn')}
                </button>
                <button
                  type="button"
                  disabled={actionLoading || shortfall > 0}
                  onClick={(e) => handleSaveTask(e, 'RESERVE_AND_SUBMIT')}
                  className="px-5 py-2.5 text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] rounded-xl shadow-md flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{t('clientTasks.reserveAndSubmitBtn')}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* TASK LIST */}
      {subTab !== 'CREATE' && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
          {loading ? (
            <div className="py-12 text-center text-xs text-slate-400">{t('clientTasks.loadingList')}</div>
          ) : tasks.length === 0 ? (
            <div className="py-12 text-center space-y-3">
              <FileText className="w-8 h-8 text-slate-600 mx-auto" />
              <div className="text-sm font-semibold text-slate-300">{t('clientTasks.empty')}</div>
              <p className="text-xs text-slate-400">
                {t('clientTasks.emptyHint')}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {tasks.map((taskItem) => (
                <div
                  key={taskItem.id}
                  className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 hover:border-slate-700 transition-colors flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                >
                  <div className="space-y-1.5 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-semibold text-amber-400">{taskItem.category_name}</span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeStyle(taskItem.status)}`}>
                        {t('clientTasks.badge.status')} {tStatus(taskItem.status)}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeStyle(taskItem.funding_status)}`}>
                        {t('clientTasks.badge.funding')} {tStatus(taskItem.funding_status)}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeStyle(taskItem.approval_status)}`}>
                        {t('clientTasks.badge.approval')} {tStatus(taskItem.approval_status)}
                      </span>
                    </div>

                    <div className="text-sm font-bold text-white">{taskItem.title}</div>
                    <div className="text-xs text-slate-400 line-clamp-1">{taskItem.description}</div>

                    <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono text-slate-300 pt-1">
                      <span>{t('clientTasks.rewardLine', { amount: formatMoney(Number(taskItem.reward_amount), taskItem.currency || clientCurrency) })}</span>
                      <span>
                        {t('clientTasks.slotsLine', {
                          done: formatNumber(taskItem.completed_assignments_count),
                          max: formatNumber(taskItem.max_assignments),
                          active: formatNumber(taskItem.active_assignments_count),
                        })}
                      </span>
                      <span className="text-amber-300 font-bold">
                        {t('clientTasks.totalBudgetLine', { amount: formatMoney(Number(taskItem.total_budget), taskItem.currency || clientCurrency) })}
                      </span>
                      <span>
                        {t('clientTasks.remainingLine', { amount: formatMoney(Number(taskItem.budget_summary?.remaining_budget ?? 0), taskItem.currency || clientCurrency) })}
                      </span>
                    </div>

                    {(taskItem.rejection_reason || taskItem.review_notes) && (
                      <div className="mt-2 p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 text-[11px] text-amber-200">
                        <strong>{t('clientTasks.adminNotes')}</strong> {taskItem.rejection_reason || taskItem.review_notes}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      onClick={() => openInspectModal(taskItem.id)}
                      className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white flex items-center gap-1"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>{t('clientTasks.inspectBtn')}</span>
                    </button>

                    {['DRAFT', 'FUNDED', 'CHANGES_REQUESTED'].includes(taskItem.status) && isClientApproved && (
                      <button
                        onClick={() => openEditTask(taskItem)}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-sky-300 flex items-center gap-1"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>{t('common.edit')}</span>
                      </button>
                    )}

                    {taskItem.status === 'DRAFT' && taskItem.funding_status === 'UNFUNDED' && isClientApproved && (
                      <button
                        onClick={() => handleReserveBudget(taskItem.id)}
                        disabled={actionLoading}
                        className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-xs font-semibold text-amber-300"
                      >
                        {t('clientTasks.fundTaskBtn')}
                      </button>
                    )}

                    {((taskItem.status === 'FUNDED' && taskItem.funding_status === 'RESERVED') ||
                      (taskItem.status === 'CHANGES_REQUESTED' && taskItem.funding_status === 'RESERVED')) &&
                      isClientApproved && (
                        <button
                          onClick={() => handleSubmitForApproval(taskItem.id, false)}
                          disabled={actionLoading}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white flex items-center gap-1"
                        >
                          <Send className="w-3 h-3" />
                          <span>{taskItem.status === 'CHANGES_REQUESTED' ? t('clientTasks.resubmitBtn') : t('clientTasks.submitApprovalBtn')}</span>
                        </button>
                      )}

                    {!['COMPLETED', 'REJECTED', 'CANCELLED', 'SUSPENDED', 'EXPIRED'].includes(taskItem.status) && (
                      <button
                        onClick={() => setCancelConfirmTask(taskItem)}
                        disabled={actionLoading}
                        className="px-3 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900/60 border border-red-800 text-xs font-semibold text-red-300"
                      >
                        {t('common.cancel')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* CANCEL TASK CONFIRMATION MODAL */}
      {cancelConfirmTask && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-[#101827] border border-red-800/70 p-6 space-y-4 shadow-2xl text-xs">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-red-950 text-red-400 shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold text-white font-display">{t('clientTasks.cancelConfirmTitle')}</h3>
                <p className="text-slate-300 leading-relaxed">
                  {t('clientTasks.cancelConfirmBody', { title: cancelConfirmTask.title })}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={actionLoading}
                onClick={() => setCancelConfirmTask(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold"
              >
                {t('clientTasks.keepTaskBtn')}
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={() => executeCancelTask(cancelConfirmTask)}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold disabled:opacity-50"
              >
                {t('clientTasks.confirmCancelBtn')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TASK INSPECTION & APPROVAL HISTORY MODAL */}
      {inspectDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="relative w-full max-w-3xl bg-[#101827] border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-5 text-slate-200 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between border-b border-slate-800 pb-3">
              <div>
                <div className="text-xs text-amber-400 font-semibold">{inspectDetail.task.category_name}</div>
                <h3 className="text-lg font-bold text-white font-display">{inspectDetail.task.title}</h3>
                <div className="text-[11px] font-mono text-slate-400">
                  {t('clientTasks.modal.taskId')} {inspectDetail.task.id}
                </div>
              </div>
              <button onClick={() => setInspectDetail(null)} className="text-slate-400 hover:text-white font-bold">
                ✕
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800">
                <div className="text-[10px] text-slate-400 font-sans">{t('clientTasks.modal.totalBudget')}</div>
                <div className="font-bold text-amber-300">
                  {formatMoney(Number(inspectDetail.task.total_budget), inspectDetail.task.currency || clientCurrency)}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800">
                <div className="text-[10px] text-slate-400 font-sans">{t('clientTasks.modal.disbursed')}</div>
                <div className="font-bold text-white">
                  {formatMoney(Number(inspectDetail.task.budget_summary.disbursed_amount), inspectDetail.task.currency || clientCurrency)}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800">
                <div className="text-[10px] text-slate-400 font-sans">{t('clientTasks.modal.remaining')}</div>
                <div className="font-bold text-emerald-300">
                  {formatMoney(Number(inspectDetail.task.budget_summary.remaining_budget), inspectDetail.task.currency || clientCurrency)}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800">
                <div className="text-[10px] text-slate-400 font-sans">{t('clientTasks.modal.released')}</div>
                <div className="font-bold text-sky-300">
                  {formatMoney(Number(inspectDetail.task.budget_summary.released_amount), inspectDetail.task.currency || clientCurrency)}
                </div>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('clientTasks.field.description')}</div>
                <p className="text-slate-200 whitespace-pre-line">{inspectDetail.task.description}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('clientTasks.field.instructions')}</div>
                <p className="text-slate-200 whitespace-pre-line">{inspectDetail.task.instructions}</p>
              </div>
              <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800">
                <div className="text-[10px] uppercase text-slate-400 font-semibold mb-1">{t('clientTasks.field.evidenceReq')}</div>
                <p className="text-slate-200 whitespace-pre-line">{inspectDetail.task.evidence_requirements}</p>
              </div>
              {inspectDetail.task.attachments && inspectDetail.task.attachments.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1.5">
                  <div className="text-[10px] uppercase text-slate-400 font-semibold">{t('clientTasks.att.title')}</div>
                  {inspectDetail.task.attachments.map((att) => (
                    <div key={att.id} className="text-xs font-mono text-amber-300 truncate">
                      {att.name} ({att.mimeType}) — {att.url}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="text-xs font-bold text-white flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>{t('clientTasks.modal.timeline')}</span>
              </div>
              <div className="space-y-2 max-h-48 overflow-y-auto">
                {inspectDetail.events.map((evt) => (
                  <div key={evt.id} className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-800 text-xs flex justify-between gap-3">
                    <div>
                      <div className="font-semibold text-amber-300">
                        {evt.event_type} ({tStatus(evt.previous_status || 'DRAFT')} → {tStatus(evt.new_status)})
                      </div>
                      {evt.notes && <div className="text-slate-300 text-[11px]">{evt.notes}</div>}
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 shrink-0">
                      {formatDateTime(evt.created_at)}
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
