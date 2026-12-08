import React, { useEffect, useState } from 'react';
import {
  Archive,
  Building2,
  CheckCircle2,
  Edit3,
  ExternalLink,
  FileSpreadsheet,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { api } from '../api.ts';
import type {
  BusinessDirectoryEntry,
  DirectoryCategoryMeta,
  DirectoryImportBatch,
  User,
} from '../types.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';
import { usePermissions } from '../hooks/usePermissions.ts';

interface AdminDirectoryTabProps {
  currentUser: User;
  onBanner: (msg: { type: 'success' | 'error'; text: string } | null) => void;
}

const SAMPLE_CSV_TEMPLATE = `business_name,category_code,location_commune,public_address,website_url,source_url,description,notes
Pharmacie Croix-Bleue Gombe (Prospect),HEALTHCARE,Gombe,"Avenue Kalemie 14, Gombe",https://example-prospect.cd,https://example-prospect.cd/about,"Officine identifiée pour vérification d'horaires publics.","Import prospect B2B Kinshasa"
TechHub Limete Industriel (Prospect),TECHNOLOGY,Limete,"10e Rue Limete, Kinshasa",,,"Pôle services informatiques à qualifier par l'équipe Kinshasa.","Aucune coordonnée privée"`;

const EVIDENCE_TYPE_OPTIONS = [
  'OFFICIAL_CHAMBER_REGISTRY',
  'OFFICIAL_PUBLIC_INSTITUTION_SITE',
  'RCCM_OR_NAT_ID_FILING',
  'GOVERNMENT_GAZETTE_OR_MINISTRY',
  'SIGNED_COMMERCIAL_VERIFICATION',
];

export const AdminDirectoryTab: React.FC<AdminDirectoryTabProps> = ({
  currentUser,
  onBanner,
}) => {
  const { t, language, formatNumber, tStatus } = useLanguage();
  const { can } = usePermissions(currentUser);
  const canManageAllDirectory = can('directory.manage');
  const canMutateEntry = (_entry?: BusinessDirectoryEntry | null) => canManageAllDirectory;

  const [items, setItems] = useState<BusinessDirectoryEntry[]>([]);
  const [categories, setCategories] = useState<DirectoryCategoryMeta[]>([]);
  const [communes, setCommunes] = useState<string[]>([]);
  const [batches, setBatches] = useState<DirectoryImportBatch[]>([]);
  const [summaryBreakdown, setSummaryBreakdown] = useState<
    Array<{ recordType: string; verificationStatus: string; count: number }>
  >([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, totalPages: 1 });

  // Filters
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [communeFilter, setCommuneFilter] = useState('ALL');
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  // Create / Edit Modal
  const [showFormModal, setShowFormModal] = useState(false);
  const [editingItem, setEditingItem] = useState<BusinessDirectoryEntry | null>(null);
  const [formName, setFormName] = useState('');
  const [formCat, setFormCat] = useState('RETAIL');
  const [formType, setFormType] = useState('UNVERIFIED_PROSPECT');
  const [formCommune, setFormCommune] = useState('Gombe');
  const [formAddress, setFormAddress] = useState('');
  const [formWebsite, setFormWebsite] = useState('');
  const [formSourceUrl, setFormSourceUrl] = useState('');
  const [formEvidenceType, setFormEvidenceType] = useState('OFFICIAL_CHAMBER_REGISTRY');
  const [formVerificationNotes, setFormVerificationNotes] = useState('');
  const [formNextReviewAt, setFormNextReviewAt] = useState('');
  const [formPublicPhone, setFormPublicPhone] = useState('');
  const [formPublicEmail, setFormPublicEmail] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formNotes, setFormNotes] = useState('');

  // Verify / Reject inline modal state
  const [decisionTarget, setDecisionTarget] = useState<{
    entry: BusinessDirectoryEntry;
    decision: 'VERIFY' | 'REJECT' | 'ARCHIVE' | 'REOPEN';
  } | null>(null);
  const [decisionSourceUrl, setDecisionSourceUrl] = useState('');
  const [decisionEvidenceType, setDecisionEvidenceType] = useState('OFFICIAL_CHAMBER_REGISTRY');
  const [decisionTargetRecordType, setDecisionTargetRecordType] = useState<'VERIFIED_PUBLIC_INSTITUTION' | 'VERIFIED_PUBLIC_BUSINESS'>('VERIFIED_PUBLIC_BUSINESS');
  const [decisionNextReviewAt, setDecisionNextReviewAt] = useState('');
  const [decisionNotes, setDecisionNotes] = useState('');

  // CSV Import panel state
  const [showCsvImport, setShowCsvImport] = useState(false);
  const [csvLabel, setCsvLabel] = useState('kinshasa-prospects-upload.csv');
  const [csvContent, setCsvContent] = useState(SAMPLE_CSV_TEMPLATE);
  const [lastImportReport, setLastImportReport] = useState<{
    batchId: string;
    totalRows: number;
    queuedRows: number;
    rejectedRows: number;
    duplicateRows: number;
    rowErrors: Array<{ line: number; businessName: string; reason: string }>;
  } | null>(null);

  const loadDirectoryData = async (targetPage = page) => {
    setLoading(true);
    try {
      const [dirRes, batchRes] = await Promise.all([
        api.adminGetDirectoryBusinesses({
          search: search || undefined,
          category: categoryFilter,
          recordType: typeFilter,
          verificationStatus: statusFilter,
          commune: communeFilter,
          page: targetPage,
          limit: 20,
        }),
        canManageAllDirectory
          ? api.adminGetDirectoryImportBatches().catch(() => ({ batches: [] }))
          : Promise.resolve({ batches: [] }),
      ]);
      setItems(dirRes.items || []);
      setCategories(dirRes.categories || []);
      setCommunes(dirRes.communes || []);
      setSummaryBreakdown(dirRes.summaryBreakdown || []);
      if (dirRes.pagination) setPagination(dirRes.pagination);
      setBatches(batchRes.batches || []);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message || t('common.error') });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDirectoryData(page);
  }, [search, categoryFilter, typeFilter, statusFilter, communeFilter, page, language]);

  const openCreateModal = () => {
    setEditingItem(null);
    setFormName('');
    setFormCat(categories[0]?.code || 'RETAIL');
    setFormType('UNVERIFIED_PROSPECT');
    setFormCommune('Gombe');
    setFormAddress('');
    setFormWebsite('');
    setFormSourceUrl('');
    setFormEvidenceType('OFFICIAL_CHAMBER_REGISTRY');
    setFormVerificationNotes('');
    setFormNextReviewAt('');
    setFormPublicPhone('');
    setFormPublicEmail('');
    setFormDescription('');
    setFormNotes('');
    setShowFormModal(true);
  };

  const openEditModal = (entry: BusinessDirectoryEntry) => {
    setEditingItem(entry);
    setFormName(entry.business_name);
    setFormCat(entry.category_code);
    setFormType(entry.record_type);
    setFormCommune(entry.location_commune || 'Gombe');
    setFormAddress(entry.public_address || '');
    setFormWebsite(entry.website_url || '');
    setFormSourceUrl(entry.source_url || '');
    setFormEvidenceType(
      entry.evidence_type && EVIDENCE_TYPE_OPTIONS.includes(entry.evidence_type)
        ? entry.evidence_type
        : 'OFFICIAL_CHAMBER_REGISTRY'
    );
    setFormVerificationNotes(entry.verification_notes || '');
    setFormNextReviewAt(entry.next_review_at ? entry.next_review_at.slice(0, 10) : '');
    setFormPublicPhone(entry.public_phone || '');
    setFormPublicEmail(entry.public_email || '');
    setFormDescription(entry.description || '');
    setFormNotes(entry.notes || '');
    setShowFormModal(true);
  };

  const handleSaveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canMutateEntry(editingItem)) return;
    setBusy(true);
    onBanner(null);
    try {
      if (editingItem) {
        await api.adminUpdateDirectoryBusiness(editingItem.id, {
          businessName: formName,
          categoryCode: formCat,
          locationCommune: formCommune,
          publicAddress: formAddress,
          websiteUrl: formWebsite,
          sourceUrl: formSourceUrl,
          evidenceType: formEvidenceType || undefined,
          verificationNotes: formVerificationNotes || undefined,
          nextReviewAt: formNextReviewAt || undefined,
          publicPhone: formPublicPhone,
          publicEmail: formPublicEmail,
          description: formDescription,
          notes: formNotes,
        });
        onBanner({ type: 'success', text: t('adminDirectory.updatedBanner', { name: formName }) });
      } else {
        await api.adminCreateDirectoryBusiness({
          businessName: formName,
          categoryCode: formCat,
          recordType: formType,
          locationCommune: formCommune,
          publicAddress: formAddress,
          websiteUrl: formWebsite,
          sourceUrl: formSourceUrl,
          evidenceType: formEvidenceType || undefined,
          verificationNotes: formVerificationNotes || undefined,
          nextReviewAt: formNextReviewAt || undefined,
          publicPhone: formPublicPhone,
          publicEmail: formPublicEmail,
          description: formDescription,
          notes: formNotes,
        });
        onBanner({
          type: 'success',
          text: t('adminDirectory.createdBanner', {
            name: formName,
            status: formType === 'UNVERIFIED_PROSPECT' ? tStatus('PENDING_REVIEW') : t(`adminDirectory.type.${formType}`),
          }),
        });
      }
      setShowFormModal(false);
      await loadDirectoryData(page);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleDecisionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decisionTarget || !canMutateEntry(decisionTarget.entry)) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.adminDecideDirectoryBusiness(decisionTarget.entry.id, {
        decision: decisionTarget.decision,
        sourceUrl: decisionSourceUrl.trim() || undefined,
        evidenceType: decisionEvidenceType || undefined,
        targetRecordType: decisionTarget.decision === 'VERIFY' ? decisionTargetRecordType : undefined,
        nextReviewAt: decisionNextReviewAt || undefined,
        verificationNotes: decisionNotes.trim() || undefined,
        notes: decisionNotes.trim() || undefined,
      });
      onBanner({
        type: 'success',
        text: t('adminDirectory.decidedBanner', {
          name: res.business.business_name,
          status: tStatus(res.business.verification_status),
          type: t(`adminDirectory.type.${res.business.record_type}`),
        }),
      });
      setDecisionTarget(null);
      setDecisionNotes('');
      setDecisionSourceUrl('');
      setDecisionNextReviewAt('');
      await loadDirectoryData(page);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleCsvUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManageAllDirectory) return;
    setBusy(true);
    onBanner(null);
    try {
      const res = await api.adminImportDirectoryCsv(csvContent, csvLabel.trim() || 'csv-upload');
      setLastImportReport(res);
      onBanner({
        type: 'success',
        text: t('adminDirectory.csvSuccessBanner', {
          batchId: res.batchId,
          queued: res.queuedRows,
          dups: res.duplicateRows,
          rejected: res.rejectedRows,
        }),
      });
      await loadDirectoryData(1);
      setPage(1);
    } catch (err: any) {
      onBanner({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const countBy = (predicate: (r: { recordType: string; verificationStatus: string; count: number }) => boolean) =>
    summaryBreakdown.filter(predicate).reduce((s, r) => s + Number(r.count || 0), 0);

  const decisionLabel = (dec: 'VERIFY' | 'REJECT' | 'ARCHIVE' | 'REOPEN') => {
    switch (dec) {
      case 'VERIFY':
        return t('adminDirectory.actionVerify');
      case 'REJECT':
        return t('adminDirectory.actionReject');
      case 'ARCHIVE':
        return t('adminDirectory.actionArchive');
      case 'REOPEN':
        return t('adminDirectory.actionReopen');
    }
  };

  const categoryLabel = (c?: DirectoryCategoryMeta | null, fallback?: string) => {
    if (!c) return fallback || '';
    return language === 'en' ? c.labelEn || c.labelFr : c.labelFr || c.labelEn;
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-base sm:text-lg font-bold text-white font-display flex items-center gap-2">
            <Building2 className="w-4 h-4 text-amber-400" />
            <span>{t('admin.directoryTitle')}</span>
          </h2>
          <p className="text-xs text-slate-400 max-w-3xl">{t('admin.directorySubtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManageAllDirectory && (
            <button
              type="button"
              onClick={() => setShowCsvImport(!showCsvImport)}
              className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 flex items-center gap-1.5"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-amber-400" />
              <span>{t('adminDirectory.csvImportBtn')}</span>
            </button>
          )}
          {canManageAllDirectory && (
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl text-xs font-bold text-amber-950 bg-gradient-to-r from-[#e7c985] to-[#d6b36a] hover:from-[#d6b36a] flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('adminDirectory.addRealBtn')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => loadDirectoryData(page)}
            className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300"
            title={t('common.refresh')}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Breakdown Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800">
          <div className="text-[11px] text-slate-400">{t('adminDirectory.kpiVerifiedTitle')}</div>
          <div className="text-xl font-bold text-emerald-400 font-mono mt-1">
            {formatNumber(
              countBy((r) => ['VERIFIED_PUBLIC_INSTITUTION', 'VERIFIED_PUBLIC_BUSINESS'].includes(r.recordType) && r.verificationStatus === 'VERIFIED')
            )}
          </div>
          <div className="text-[10px] text-slate-500">
            {t('adminDirectory.kpiVerifiedBreak', {
              inst: countBy((r) => r.recordType === 'VERIFIED_PUBLIC_INSTITUTION' && r.verificationStatus === 'VERIFIED'),
              biz: countBy((r) => r.recordType === 'VERIFIED_PUBLIC_BUSINESS' && r.verificationStatus === 'VERIFIED'),
            })}
          </div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800">
          <div className="text-[11px] text-slate-400">{t('adminDirectory.kpiPendingTitle')}</div>
          <div className="text-xl font-bold text-amber-300 font-mono mt-1">
            {formatNumber(countBy((r) => r.verificationStatus === 'PENDING_REVIEW'))}
          </div>
          <div className="text-[10px] text-slate-500">{t('adminDirectory.kpiPendingSub')}</div>
        </div>
        <div className="p-4 rounded-xl bg-[#101827] border border-slate-800">
          <div className="text-[11px] text-slate-400">{t('adminDirectory.kpiRejectedTitle')}</div>
          <div className="text-xl font-bold text-slate-300 font-mono mt-1">
            {formatNumber(countBy((r) => ['REJECTED', 'ARCHIVED'].includes(r.verificationStatus)))}
          </div>
          <div className="text-[10px] text-slate-500">{t('adminDirectory.kpiRejectedSub')}</div>
        </div>
      </div>

      {/* CSV Import Drawer */}
      {showCsvImport && canManageAllDirectory && (
        <div className="p-6 rounded-2xl bg-[#101827] border border-amber-500/40 space-y-4 text-xs">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-bold text-white font-display">{t('adminDirectory.csvTitle')}</h3>
              <p className="text-slate-400 mt-0.5">{t('adminDirectory.csvHelp')}</p>
            </div>
            <button type="button" onClick={() => setShowCsvImport(false)} className="text-slate-400 hover:text-white">
              ✕
            </button>
          </div>

          <form onSubmit={handleCsvUpload} className="space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.csvBatchLabel')}</label>
                <input
                  type="text"
                  required
                  value={csvLabel}
                  onChange={(e) => setCsvLabel(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                />
              </div>
              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.csvFileLabel')}</label>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    setCsvLabel(file.name);
                    file.text().then((txt) => setCsvContent(txt));
                  }}
                  className="w-full text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-800 file:text-amber-300"
                />
              </div>
            </div>

            <textarea
              rows={5}
              required
              value={csvContent}
              onChange={(e) => setCsvContent(e.target.value)}
              className="w-full p-3 rounded-xl bg-slate-950 border border-slate-700 font-mono text-[11px] text-slate-200"
            />

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCsvContent(SAMPLE_CSV_TEMPLATE)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white"
              >
                {t('adminDirectory.csvLoadTemplate')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold disabled:opacity-50"
              >
                {busy ? t('adminDirectory.csvValidating') : t('adminDirectory.csvSubmit')}
              </button>
            </div>
          </form>

          {lastImportReport && (
            <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
              <div className="font-mono text-emerald-300">
                {t('adminDirectory.csvReport', {
                  batchId: lastImportReport.batchId,
                  total: lastImportReport.totalRows,
                  queued: lastImportReport.queuedRows,
                  dups: lastImportReport.duplicateRows,
                  rejected: lastImportReport.rejectedRows,
                })}
              </div>
              {lastImportReport.rowErrors.length > 0 && (
                <ul className="space-y-1 text-red-300 text-[11px] font-mono">
                  {lastImportReport.rowErrors.slice(0, 8).map((err, idx) => (
                    <li key={idx}>
                      {t('adminDirectory.csvRowError', {
                        line: err.line,
                        name: err.businessName,
                        reason: err.reason,
                      })}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {batches.length > 0 && (
            <div className="pt-2 border-t border-slate-800 space-y-1.5">
              <div className="font-semibold text-slate-300">{t('adminDirectory.csvRecentBatches')}</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {batches.slice(0, 4).map((b) => (
                  <div key={b.id} className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 font-mono text-[11px] flex justify-between">
                    <span className="text-slate-200 truncate">{b.source_label}</span>
                    <span className="text-amber-300 shrink-0">
                      {t('adminDirectory.csvBatchStats', {
                        queued: b.queued_rows,
                        rejected: b.rejected_rows,
                      })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Search & Filters */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-3 p-4 rounded-2xl bg-[#101827] border border-slate-800 text-xs">
        <div className="md:col-span-4 relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={t('adminDirectory.searchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
          />
        </div>
        <div className="md:col-span-2">
          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
          >
            <option value="ALL">{t('adminDirectory.allSectors')}</option>
            {categories.map((c) => (
              <option key={c.code} value={c.code}>
                {categoryLabel(c)}
              </option>
            ))}
          </select>
        </div>
        <div className="md:col-span-2">
          <select
            value={typeFilter}
            onChange={(e) => {
              setTypeFilter(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
          >
            <option value="ALL">{t('adminDirectory.allTypes')}</option>
            <option value="VERIFIED_PUBLIC_INSTITUTION">{t('adminDirectory.type.VERIFIED_PUBLIC_INSTITUTION')}</option>
            <option value="VERIFIED_PUBLIC_BUSINESS">{t('adminDirectory.type.VERIFIED_PUBLIC_BUSINESS')}</option>
            <option value="UNVERIFIED_PROSPECT">{t('adminDirectory.type.UNVERIFIED_PROSPECT')}</option>
          </select>
        </div>
        <div className="md:col-span-2">
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
          >
            <option value="ALL">{t('adminDirectory.allStatuses')}</option>
            <option value="PENDING_REVIEW">{tStatus('PENDING_REVIEW')}</option>
            <option value="VERIFIED">{tStatus('VERIFIED')}</option>
            <option value="REJECTED">{tStatus('REJECTED')}</option>
            <option value="ARCHIVED">{tStatus('ARCHIVED')}</option>
          </select>
        </div>
        <div className="md:col-span-2">
          <select
            value={communeFilter}
            onChange={(e) => {
              setCommuneFilter(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
          >
            <option value="ALL">{t('adminDirectory.allCommunes')}</option>
            {communes.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Inline Verification / Decision Box */}
      {decisionTarget && canMutateEntry(decisionTarget.entry) && (
        <form
          onSubmit={handleDecisionSubmit}
          className="p-5 rounded-2xl bg-slate-900 border border-amber-500/50 space-y-3 text-xs"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
            <div className="font-bold text-white">
              {decisionLabel(decisionTarget.decision)} — {decisionTarget.entry.business_name}
            </div>
            <button type="button" onClick={() => setDecisionTarget(null)} className="text-slate-400 hover:text-white">
              ✕
            </button>
          </div>
          {decisionTarget.decision === 'VERIFY' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminDirectory.decisionEvidenceLabel')}
                </label>
                <select
                  value={decisionEvidenceType}
                  onChange={(e) => setDecisionEvidenceType(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                >
                  {EVIDENCE_TYPE_OPTIONS.map((et) => (
                    <option key={et} value={et}>
                      {t(`adminDirectory.evidence.${et}`)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminDirectory.decisionTargetTypeLabel')}
                </label>
                <select
                  value={decisionTargetRecordType}
                  onChange={(e) => {
                    setDecisionTargetRecordType(e.target.value as 'VERIFIED_PUBLIC_INSTITUTION' | 'VERIFIED_PUBLIC_BUSINESS');
                  }}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                >
                  <option value="VERIFIED_PUBLIC_INSTITUTION">{t('adminDirectory.type.VERIFIED_PUBLIC_INSTITUTION')}</option>
                  <option value="VERIFIED_PUBLIC_BUSINESS">{t('adminDirectory.type.VERIFIED_PUBLIC_BUSINESS')}</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminDirectory.decisionSourceUrlLabel')}
                </label>
                <input
                  type="url"
                  required
                  value={decisionSourceUrl}
                  onChange={(e) => setDecisionSourceUrl(e.target.value)}
                  placeholder="https://official-public-source.cd"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminDirectory.decisionNextReviewLabel')}
                </label>
                <input
                  type="date"
                  value={decisionNextReviewAt}
                  onChange={(e) => setDecisionNextReviewAt(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono"
                />
              </div>
            </div>
          )}
          <div>
            <label className="block text-slate-300 font-medium mb-1">
              {decisionTarget.decision === 'REJECT'
                ? t('adminDirectory.decisionRejectLabel')
                : decisionTarget.decision === 'VERIFY'
                  ? t('adminDirectory.decisionVerifyLabel')
                  : t('adminDirectory.decisionNotesLabel')}
            </label>
            <textarea
              rows={2}
              required={decisionTarget.decision === 'REJECT' || decisionTarget.decision === 'VERIFY'}
              value={decisionNotes}
              onChange={(e) => setDecisionNotes(e.target.value)}
              placeholder={t('adminDirectory.decisionNotesPlaceholder')}
              className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setDecisionTarget(null)} className="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300">
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold"
            >
              {t('adminDirectory.confirmDecisionBtn', { decision: decisionLabel(decisionTarget.decision) })}
            </button>
          </div>
        </form>
      )}

      {/* Records Table */}
      <div className="p-6 rounded-2xl bg-[#101827] border border-slate-800 space-y-4">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[11px]">
                <th className="py-2.5 pr-3">{t('adminDirectory.colBusinessSector')}</th>
                <th className="py-2.5 pr-3">{t('adminDirectory.colTypeStatus')}</th>
                <th className="py-2.5 pr-3">{t('adminDirectory.colCommuneAddress')}</th>
                <th className="py-2.5 pr-3">{t('adminDirectory.colEvidenceUrl')}</th>
                <th className="py-2.5 text-right">{t('adminDirectory.colGovernance')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {items.map((entry) => (
                <tr key={entry.id} className="hover:bg-slate-900/40">
                  <td className="py-3 pr-3 max-w-xs">
                    <div className="font-semibold text-white">{entry.business_name}</div>
                    <div className="text-[11px] text-amber-300">
                      {categoryLabel(entry.categoryMeta, entry.category_code)}
                    </div>
                  </td>
                  <td className="py-3 pr-3 whitespace-nowrap space-y-1">
                    <div className="font-mono text-[10px] text-slate-300">
                      {t(`adminDirectory.type.${entry.record_type}`)}
                    </div>
                    <span
                      className={`inline-block px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                        entry.verification_status === 'VERIFIED'
                          ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                          : entry.verification_status === 'PENDING_REVIEW'
                          ? 'bg-amber-950 text-amber-300 border-amber-800'
                          : entry.verification_status === 'REJECTED'
                          ? 'bg-red-950 text-red-300 border-red-800'
                          : 'bg-slate-800 text-slate-400 border-slate-700'
                      }`}
                    >
                      {tStatus(entry.verification_status)}
                    </span>
                  </td>
                  <td className="py-3 pr-3 text-[11px] text-slate-300 max-w-xs">
                    <div>{entry.location_commune}, {entry.location_city}</div>
                    {entry.public_address && <div className="text-slate-500 truncate">{entry.public_address}</div>}
                  </td>
                  <td className="py-3 pr-3 text-[11px] font-mono space-y-0.5">
                    {entry.evidence_type && (
                      <div className="text-[10px] text-amber-300/90">
                        {(() => {
                          const evKey = `adminDirectory.evidence.${entry.evidence_type}`;
                          const resolved = t(evKey);
                          return resolved === evKey ? entry.evidence_type : resolved;
                        })()}
                      </div>
                    )}
                    {entry.source_url ? (
                      <a
                        href={entry.source_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-sky-300 hover:underline inline-flex items-center gap-1 max-w-[180px] truncate"
                      >
                        <ExternalLink className="w-3 h-3 shrink-0" />
                        <span className="truncate">{entry.source_url}</span>
                      </a>
                    ) : (
                      <span className="text-slate-500">—</span>
                    )}
                  </td>
                  <td className="py-3 text-right whitespace-nowrap">
                    {canMutateEntry(entry) && (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openEditModal(entry)}
                          className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
                          title={t('adminDirectory.actionEdit')}
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        {entry.verification_status !== 'VERIFIED' && (
                          <button
                            type="button"
                            onClick={() => {
                              const defType =
                                entry.record_type === 'VERIFIED_PUBLIC_INSTITUTION'
                                  ? 'VERIFIED_PUBLIC_INSTITUTION'
                                  : 'VERIFIED_PUBLIC_BUSINESS';
                              setDecisionTarget({ entry, decision: 'VERIFY' });
                              setDecisionTargetRecordType(defType);
                              setDecisionEvidenceType(
                                entry.evidence_type && EVIDENCE_TYPE_OPTIONS.includes(entry.evidence_type)
                                  ? entry.evidence_type
                                  : 'OFFICIAL_CHAMBER_REGISTRY'
                              );
                              setDecisionSourceUrl(entry.source_url || '');
                              setDecisionNextReviewAt(entry.next_review_at ? entry.next_review_at.slice(0, 10) : '');
                              setDecisionNotes(entry.verification_notes || '');
                            }}
                            className="p-1.5 rounded-lg bg-emerald-950 hover:bg-emerald-900 border border-emerald-700 text-emerald-300"
                            title={t('adminDirectory.actionVerify')}
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {entry.verification_status !== 'REJECTED' && (
                          <button
                            type="button"
                            onClick={() => {
                              setDecisionTarget({ entry, decision: 'REJECT' });
                              setDecisionNotes('');
                            }}
                            className="p-1.5 rounded-lg bg-red-950 hover:bg-red-900 border border-red-800 text-red-300"
                            title={t('adminDirectory.actionReject')}
                          >
                            <XCircle className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {entry.verification_status !== 'ARCHIVED' ? (
                          <button
                            type="button"
                            onClick={() => {
                              setDecisionTarget({ entry, decision: 'ARCHIVE' });
                              setDecisionNotes('');
                            }}
                            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                            title={t('adminDirectory.actionArchive')}
                          >
                            <Archive className="w-3.5 h-3.5" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setDecisionTarget({ entry, decision: 'REOPEN' });
                              setDecisionNotes('');
                            }}
                            className="p-1.5 rounded-lg bg-amber-950 hover:bg-amber-900 border border-amber-700 text-amber-300"
                            title={t('adminDirectory.actionReopen')}
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {pagination.totalPages > 1 && (
          <div className="flex items-center justify-between text-xs text-slate-400 pt-2">
            <span>
              {t('common.page')} {formatNumber(pagination.page)} / {formatNumber(pagination.totalPages)} ({formatNumber(pagination.total)})
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 rounded-lg bg-slate-800 text-slate-200 disabled:opacity-40"
              >
                ←
              </button>
              <button
                type="button"
                disabled={page >= pagination.totalPages}
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                className="px-3 py-1 rounded-lg bg-slate-800 text-slate-200 disabled:opacity-40"
              >
                →
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Create / Edit Modal */}
      {showFormModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-[#111927] border border-slate-700 p-6 space-y-4 text-xs max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-base font-bold text-white font-display flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-400" />
                <span>{editingItem ? t('adminDirectory.modalEditTitle') : t('adminDirectory.modalAddTitle')}</span>
              </h3>
              <button type="button" onClick={() => setShowFormModal(false)} className="text-slate-400 hover:text-white">
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveEntry} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldBusinessName')}</label>
                  <input
                    type="text"
                    required
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldSector')}</label>
                  <select
                    value={formCat}
                    onChange={(e) => setFormCat(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  >
                    {categories.map((c) => (
                      <option key={c.code} value={c.code}>
                        {categoryLabel(c)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {!editingItem && (
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldType')}</label>
                  <select
                    value={formType}
                    onChange={(e) => {
                      setFormType(e.target.value);
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  >
                    <option value="UNVERIFIED_PROSPECT">{t('adminDirectory.typeOptProspect')}</option>
                    <option value="VERIFIED_PUBLIC_INSTITUTION">{t('adminDirectory.typeOptPubInst')}</option>
                    <option value="VERIFIED_PUBLIC_BUSINESS">{t('adminDirectory.typeOptPubBiz')}</option>
                  </select>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldCommune')}</label>
                  <input
                    type="text"
                    required
                    value={formCommune}
                    onChange={(e) => setFormCommune(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldAddress')}</label>
                  <input
                    type="text"
                    value={formAddress}
                    onChange={(e) => setFormAddress(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldWebsite')}</label>
                  <input
                    type="url"
                    value={formWebsite}
                    onChange={(e) => setFormWebsite(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldSourceUrl')}</label>
                  <input
                    type="url"
                    required={formType === 'VERIFIED_PUBLIC_BUSINESS' || formType === 'VERIFIED_PUBLIC_INSTITUTION'}
                    value={formSourceUrl}
                    onChange={(e) => setFormSourceUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldEvidenceType')}</label>
                  <select
                    value={formEvidenceType}
                    onChange={(e) => setFormEvidenceType(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  >
                    {EVIDENCE_TYPE_OPTIONS.map((et) => (
                      <option key={et} value={et}>
                        {t(`adminDirectory.evidence.${et}`)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldNextReview')}</label>
                  <input
                    type="date"
                    value={formNextReviewAt}
                    onChange={(e) => setFormNextReviewAt(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  {t('adminDirectory.fieldVerificationNotes', {
                    req:
                      formType === 'VERIFIED_PUBLIC_BUSINESS' || formType === 'VERIFIED_PUBLIC_INSTITUTION'
                        ? t('adminDirectory.reqForVerified')
                        : t('adminDirectory.optParen'),
                  })}
                </label>
                <textarea
                  rows={2}
                  required={formType === 'VERIFIED_PUBLIC_BUSINESS' || formType === 'VERIFIED_PUBLIC_INSTITUTION'}
                  value={formVerificationNotes}
                  onChange={(e) => setFormVerificationNotes(e.target.value)}
                  placeholder={t('adminDirectory.verificationNotesPlaceholder')}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldPhone')}</label>
                  <input
                    type="text"
                    value={formPublicPhone}
                    onChange={(e) => setFormPublicPhone(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldEmail')}</label>
                  <input
                    type="email"
                    value={formPublicEmail}
                    onChange={(e) => setFormPublicEmail(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldDescription')}</label>
                <textarea
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">{t('adminDirectory.fieldInternalNotes')}</label>
                <textarea
                  rows={2}
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
                <button type="button" onClick={() => setShowFormModal(false)} className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300">
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2 rounded-xl bg-gradient-to-r from-[#e7c985] to-[#d6b36a] text-amber-950 font-bold disabled:opacity-50"
                >
                  {busy
                    ? t('adminDirectory.savingBtn')
                    : editingItem
                      ? t('adminDirectory.saveChangesBtn')
                      : t('adminDirectory.createRecordBtn')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
