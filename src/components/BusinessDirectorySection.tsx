import React, { useEffect, useState } from 'react';
import {
  Building2,
  ExternalLink,
  Globe,
  MapPin,
  Search,
  ShieldCheck,
  RotateCcw,
} from 'lucide-react';
import { api } from '../api.ts';
import type { BusinessDirectoryEntry, DirectoryCategoryMeta } from '../types.ts';
import { useLanguage } from '../i18n/LanguageContext.tsx';

export const BusinessDirectorySection: React.FC = () => {
  const { t, language, formatDate, formatNumber } = useLanguage();
  const isFr = language === 'fr';
  const isLn = language === 'ln';

  const [items, setItems] = useState<BusinessDirectoryEntry[]>([]);
  const [categories, setCategories] = useState<DirectoryCategoryMeta[]>([]);
  const [communes, setCommunes] = useState<string[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [recordType, setRecordType] = useState<string>('ALL');
  const [commune, setCommune] = useState<string>('ALL');
  const [search, setSearch] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [total, setTotal] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(false);

  const loadDirectory = async (targetPage = page) => {
    setLoading(true);
    try {
      const [catRes, listRes] = await Promise.all([
        categories.length === 0 ? api.getDirectoryCategories() : Promise.resolve({ categories }),
        api.getDirectoryBusinesses({
          category: selectedCategory,
          recordType,
          commune,
          search,
          page: targetPage,
          limit: 9,
        }),
      ]);
      setCategories(catRes.categories || listRes.categories || []);
      setItems(listRes.items || []);
      setCommunes(listRes.communes || []);
      setTotal(listRes.pagination?.total || 0);
      setTotalPages(listRes.pagination?.totalPages || 1);
    } catch (err) {
      console.error('Failed loading Kinshasa directory:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDirectory(page);
  }, [selectedCategory, recordType, commune, search, page]);

  const getCategoryLabel = (cat?: DirectoryCategoryMeta | null, fallbackCode?: string) => {
    if (!cat) return fallbackCode || '';
    if (isLn) return cat.labelLn;
    if (isFr) return cat.labelFr;
    return cat.labelEn;
  };

  const resetFilters = () => {
    setSelectedCategory('ALL');
    setRecordType('ALL');
    setCommune('ALL');
    setSearch('');
    setPage(1);
  };

  return (
    <section id="kinshasa-directory" className="px-6 lg:px-12 scroll-mt-20">
      <div className="max-w-7xl mx-auto space-y-8">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div className="space-y-2">
            <div className="text-xs text-amber-400 font-semibold tracking-wider uppercase">
              {t('directory.eyebrow')}
            </div>
            <h2 className="text-3xl font-extrabold text-white font-display">
              {t('directory.title')}
            </h2>
            <p className="text-xs sm:text-sm text-slate-400 max-w-3xl">
              {t('directory.subtitle')}
            </p>
          </div>
          <div className="text-xs font-mono text-slate-400 shrink-0">
            {t('directory.publishedSummary', { total: formatNumber(total) })}
          </div>
        </div>

        {/* Truthful Non-Endorsement Disclosure */}
        <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-start gap-3 text-xs text-slate-300">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <p className="leading-relaxed">{t('directory.nonEndorsementNote')}</p>
        </div>

        {/* 12 Sectors Quick Filter Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          <button
            type="button"
            onClick={() => {
              setSelectedCategory('ALL');
              setPage(1);
            }}
            className={`text-left p-3 rounded-xl border text-xs transition-all ${
              selectedCategory === 'ALL'
                ? 'bg-amber-500/15 border-amber-500/60 text-amber-200 font-bold'
                : 'bg-[#101827] border-slate-800 text-slate-300 hover:border-slate-700'
            }`}
          >
            <div className="font-semibold truncate">{t('directory.allCategories')}</div>
            <div className="text-[11px] font-mono text-slate-400 mt-0.5">
              {t('directory.totalLabel', { total: formatNumber(total) })}
            </div>
          </button>

          {categories.map((cat) => {
            const active = selectedCategory === cat.code;
            return (
              <button
                key={cat.code}
                type="button"
                onClick={() => {
                  setSelectedCategory(active ? 'ALL' : cat.code);
                  setPage(1);
                }}
                className={`text-left p-3 rounded-xl border text-xs transition-all ${
                  active
                    ? 'bg-amber-500/15 border-amber-500/60 text-amber-200 font-bold'
                    : 'bg-[#101827] border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="font-semibold truncate" title={getCategoryLabel(cat)}>
                  {getCategoryLabel(cat)}
                </div>
                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                  {t('directory.listedCount', { count: Number(cat.verifiedCount || 0) })}
                </div>
              </button>
            );
          })}
        </div>

        {/* Search & Filter Controls */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 p-4 rounded-2xl bg-[#101827] border border-slate-800 text-xs">
          <div className="md:col-span-5 relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={t('directory.searchPlaceholder')}
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white focus:outline-none focus:border-amber-400"
            />
          </div>

          <div className="md:col-span-3">
            <select
              value={selectedCategory}
              onChange={(e) => {
                setSelectedCategory(e.target.value);
                setPage(1);
              }}
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
            >
              <option value="ALL">{t('directory.allCategories')}</option>
              {categories.map((cat) => (
                <option key={cat.code} value={cat.code}>
                  {getCategoryLabel(cat)}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-2">
            <select
              value={commune}
              onChange={(e) => {
                setCommune(e.target.value);
                setPage(1);
              }}
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
            >
              <option value="ALL">{t('directory.allCommunes')}</option>
              {communes.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-2">
            <select
              value={recordType}
              onChange={(e) => {
                setRecordType(e.target.value);
                setPage(1);
              }}
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-white"
            >
              <option value="ALL">{t('directory.allTypes')}</option>
              <option value="VERIFIED_PUBLIC_INSTITUTION">
                {t('directory.type.VERIFIED_PUBLIC_INSTITUTION')}
              </option>
              <option value="VERIFIED_PUBLIC_BUSINESS">
                {t('directory.type.VERIFIED_PUBLIC_BUSINESS')}
              </option>
            </select>
          </div>
        </div>

        {/* Business Cards */}
        {loading && items.length === 0 ? (
          <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center text-xs text-slate-400">
            {t('directory.loading')}
          </div>
        ) : items.length === 0 ? (
          <div className="p-10 rounded-2xl bg-[#101827] border border-slate-800 text-center space-y-3">
            <p className="text-xs text-slate-400">{t('directory.noResults')}</p>
            <button
              type="button"
              onClick={resetFilters}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{t('directory.resetFilters')}</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {items.map((item) => {
              const isPublicInstitution = item.record_type === 'VERIFIED_PUBLIC_INSTITUTION';
              return (
                <article
                  key={item.id}
                  className="p-5 rounded-2xl bg-[#101827] border border-slate-800 flex flex-col justify-between gap-4 hover:border-slate-700 transition-colors"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[11px] font-semibold text-amber-400">
                        {getCategoryLabel(item.categoryMeta, item.category_code)}
                      </span>
                      {isPublicInstitution ? (
                        <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-indigo-950/70 text-indigo-300 border border-indigo-700/60 shrink-0">
                          {t('directory.badge.VERIFIED_PUBLIC_INSTITUTION')}
                        </span>
                      ) : (
                        <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-950/70 text-emerald-300 border border-emerald-700/60 shrink-0">
                          {t('directory.badge.VERIFIED_PUBLIC_BUSINESS')}
                        </span>
                      )}
                    </div>

                    <div>
                      <h3 className="text-sm font-bold text-white font-display flex items-start gap-2">
                        <Building2 className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                        <span>{item.business_name}</span>
                      </h3>
                      <div className="text-[11px] text-slate-400 mt-1 flex items-center gap-1.5">
                        <MapPin className="w-3 h-3 text-amber-400/80 shrink-0" />
                        <span>
                          {item.location_commune}, {item.location_city}
                          {item.public_address ? ` · ${item.public_address}` : ''}
                        </span>
                      </div>
                    </div>

                    {item.description && (
                      <p className="text-xs text-slate-300 leading-relaxed line-clamp-3">
                        {item.description}
                      </p>
                    )}
                  </div>

                  <div className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <div className="flex items-center gap-3">
                      {item.website_url && (
                        <a
                          href={item.website_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-amber-300 hover:text-amber-200 inline-flex items-center gap-1 font-medium"
                        >
                          <Globe className="w-3 h-3" />
                          <span>{t('directory.websiteLabel')}</span>
                        </a>
                      )}
                      {item.source_url && (
                        <a
                          href={item.source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-slate-300 hover:text-white inline-flex items-center gap-1 font-mono"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>{t('directory.sourceLabel')}</span>
                        </a>
                      )}
                    </div>
                    {item.last_checked_at && (
                      <span className="text-[10px] font-mono text-slate-500">
                        {formatDate(item.last_checked_at)}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between text-xs text-slate-400 pt-2">
            <span>
              {t('common.pageOf', { page, totalPages, total: formatNumber(total) })}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                ←
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                →
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
