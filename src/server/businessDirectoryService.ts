/**
 * AURUM — Kinshasa Business Directory & Prospective Clients Service
 *
 * Strictly enforces two record classifications:
 * 1. VERIFIED_PUBLIC_BUSINESS / VERIFIED_PUBLIC_INSTITUTION — genuine public institution/business
 *    backed by an official public source URL (never fabricates private contacts or endorsements).
 * 2. UNVERIFIED_PROSPECT — potential commercial lead staged for administrator verification.
 */

import { db, IDatabaseExecutor, generateId, logAudit, toSqlDateTime } from './db.ts';

export type BusinessRecordType =
  | 'VERIFIED_PUBLIC_INSTITUTION'
  | 'VERIFIED_PUBLIC_BUSINESS'
  | 'UNVERIFIED_PROSPECT';

export type DirectoryVerificationStatus =
  | 'PENDING_REVIEW'
  | 'VERIFIED'
  | 'REJECTED'
  | 'ARCHIVED';

export type BusinessEvidenceType =
  | 'OFFICIAL_PUBLIC_INSTITUTION_SITE'
  | 'OFFICIAL_CHAMBER_REGISTRY'
  | 'RCCM_OR_NAT_ID_FILING'
  | 'GOVERNMENT_GAZETTE_OR_MINISTRY'
  | 'SIGNED_COMMERCIAL_VERIFICATION';

export const PUBLIC_VERIFICATION_EVIDENCE_TYPES: BusinessEvidenceType[] = [
  'OFFICIAL_PUBLIC_INSTITUTION_SITE',
  'OFFICIAL_CHAMBER_REGISTRY',
  'RCCM_OR_NAT_ID_FILING',
  'GOVERNMENT_GAZETTE_OR_MINISTRY',
  'SIGNED_COMMERCIAL_VERIFICATION',
];

export const ALLOWED_EVIDENCE_TYPES = new Set<string>([
  ...PUBLIC_VERIFICATION_EVIDENCE_TYPES,
]);

export interface DirectoryCategoryMeta {
  code: string;
  labelFr: string;
  labelLn: string;
  labelEn: string;
}

export const DIRECTORY_CATEGORIES: DirectoryCategoryMeta[] = [
  { code: 'HOTELS_HOSPITALITY', labelFr: 'Hôtels et hôtellerie', labelLn: 'Baotɛlɛ mpe boyambi bapaya', labelEn: 'Hotels and hospitality' },
  { code: 'RESTAURANTS', labelFr: 'Restaurants et restauration', labelLn: 'Barestora mpe bilei', labelEn: 'Restaurants' },
  { code: 'RETAIL', labelFr: 'Commerce de détail', labelLn: 'Magazini mpe botɛki ya mike', labelEn: 'Retail businesses' },
  { code: 'SUPERMARKETS', labelFr: 'Supermarchés et alimentation', labelLn: 'Supermarché mpe bilei', labelEn: 'Supermarkets' },
  { code: 'TECHNOLOGY', labelFr: 'Entreprises technologiques', labelLn: 'Bakompani ya teknolozi', labelEn: 'Technology companies' },
  { code: 'LOGISTICS', labelFr: 'Logistique et transport', labelLn: 'Transport mpe logistiki', labelEn: 'Logistics businesses' },
  { code: 'PROFESSIONAL_SERVICES', labelFr: 'Services professionnels', labelLn: 'Misala ya baprofesionɛlɛ', labelEn: 'Professional services' },
  { code: 'EDUCATION', labelFr: 'Établissements éducatifs', labelLn: 'Bateyi mpe biteyelo', labelEn: 'Education providers' },
  { code: 'HEALTHCARE', labelFr: 'Santé et établissements médicaux', labelLn: 'Bokɔlɔngɔnɔ mpe lopitalo', labelEn: 'Healthcare businesses' },
  { code: 'FINANCIAL_SERVICES', labelFr: 'Services financiers', labelLn: 'Misala ya mbongo', labelEn: 'Financial services' },
  { code: 'TOURISM', labelFr: 'Opérateurs touristiques', labelLn: 'Bakambi ya mobembo', labelEn: 'Tourism operators' },
  { code: 'REAL_ESTATE', labelFr: 'Immobilier et gestion foncière', labelLn: 'Bandako mpe mabele', labelEn: 'Real estate businesses' },
];

export const DIRECTORY_CATEGORY_SET = new Set(DIRECTORY_CATEGORIES.map((c) => c.code));

export interface DirectorySeedBlueprint {
  id: string;
  businessName: string;
  categoryCode: string;
  recordType: BusinessRecordType;
  verificationStatus: DirectoryVerificationStatus;
  locationCommune: string;
  publicAddress: string | null;
  websiteUrl: string | null;
  publicPhone: string | null;
  publicEmail: string | null;
  description: string;
  sourceUrl: string | null;
  evidenceType?: BusinessEvidenceType | null;
  verificationNotes?: string | null;
  notes: string;
}

export const INITIAL_KINSHASA_DIRECTORY: DirectorySeedBlueprint[] = [
  // VERIFIED_PUBLIC_INSTITUTION / VERIFIED_PUBLIC_BUSINESS — Backed by explicit official evidence.
  // Never implies an AURUM commercial client relationship or endorsement.
  {
    id: 'bd_pub_bcc_kin',
    businessName: 'Banque Centrale du Congo (BCC)',
    categoryCode: 'FINANCIAL_SERVICES',
    recordType: 'VERIFIED_PUBLIC_INSTITUTION',
    verificationStatus: 'VERIFIED',
    locationCommune: 'Gombe',
    publicAddress: 'Boulevard Colonel Tshatshi n° 563, Gombe, Kinshasa',
    websiteUrl: 'https://www.bcc.cd',
    publicPhone: null,
    publicEmail: null,
    description: 'Institution publique d’émission monétaire nationale et de supervision bancaire en République Démocratique du Congo.',
    sourceUrl: 'https://www.bcc.cd',
    evidenceType: 'OFFICIAL_PUBLIC_INSTITUTION_SITE',
    verificationNotes: 'Portail officiel de l’autorité monétaire vérifié ; mention documentaire sans relation commerciale AURUM.',
    notes: 'Référence institutionnelle publique vérifiée. Aucune relation commerciale ni recommandation AURUM.',
  },
  {
    id: 'bd_pub_unikin_lemba',
    businessName: 'Université de Kinshasa (UNIKIN)',
    categoryCode: 'EDUCATION',
    recordType: 'VERIFIED_PUBLIC_INSTITUTION',
    verificationStatus: 'VERIFIED',
    locationCommune: 'Lemba',
    publicAddress: 'Mont-Amba, Commune de Lemba, Kinshasa',
    websiteUrl: 'https://www.unikin.ac.cd',
    publicPhone: null,
    publicEmail: null,
    description: 'Établissement public d’enseignement supérieur et de recherche situé au Mont-Amba, Kinshasa.',
    sourceUrl: 'https://www.unikin.ac.cd',
    evidenceType: 'OFFICIAL_PUBLIC_INSTITUTION_SITE',
    verificationNotes: 'Portail institutionnel académique public vérifié ; aucune relation commerciale AURUM.',
    notes: 'Entité académique publique vérifiée via portail officiel. Aucune relation client AURUM.',
  },
  {
    id: 'bd_pub_anapi_gombe',
    businessName: 'ANAPI — Agence Nationale pour la Promotion des Investissements',
    categoryCode: 'PROFESSIONAL_SERVICES',
    recordType: 'VERIFIED_PUBLIC_INSTITUTION',
    verificationStatus: 'VERIFIED',
    locationCommune: 'Gombe',
    publicAddress: 'Croisement Boulevard du 30 Juin & Avenue 1ère République, Gombe, Kinshasa',
    websiteUrl: 'https://www.investindrc.cd',
    publicPhone: null,
    publicEmail: null,
    description: 'Organisme public d’accompagnement des investisseurs et d’information économique en RDC.',
    sourceUrl: 'https://www.investindrc.cd',
    evidenceType: 'OFFICIAL_PUBLIC_INSTITUTION_SITE',
    verificationNotes: 'Site officiel investindrc.cd vérifié ; mention strictement documentaire sans lien contractuel AURUM.',
    notes: 'Source officielle publique consultée. Ne constitue pas un client ni un partenaire contractuel AURUM.',
  },
  {
    id: 'bd_pub_fec_gombe',
    businessName: 'Fédération des Entreprises du Congo (FEC)',
    categoryCode: 'PROFESSIONAL_SERVICES',
    recordType: 'VERIFIED_PUBLIC_BUSINESS',
    verificationStatus: 'VERIFIED',
    locationCommune: 'Gombe',
    publicAddress: 'Avenue des Aviateurs n° 10, Gombe, Kinshasa',
    websiteUrl: 'https://www.fec-rdc.com',
    publicPhone: null,
    publicEmail: null,
    description: 'Chambre patronale et interprofessionnelle représentant le secteur privé formel en RDC.',
    sourceUrl: 'https://www.fec-rdc.com',
    evidenceType: 'OFFICIAL_CHAMBER_REGISTRY',
    verificationNotes: 'Chambre patronale et registre professionnel officiel vérifié sans relation client AURUM.',
    notes: 'Information publique officielle ; mentionnée à titre documentaire uniquement.',
  },
  {
    id: 'bd_pub_snel_gombe',
    businessName: 'SNEL SA — Société Nationale d’Électricité',
    categoryCode: 'LOGISTICS',
    recordType: 'VERIFIED_PUBLIC_INSTITUTION',
    verificationStatus: 'VERIFIED',
    locationCommune: 'Gombe',
    publicAddress: 'Avenue de la Justice n° 2381, Gombe, Kinshasa',
    websiteUrl: 'https://www.snel.cd',
    publicPhone: null,
    publicEmail: null,
    description: 'Entreprise publique nationale de production, transport et distribution d’énergie électrique en RDC.',
    sourceUrl: 'https://www.snel.cd',
    evidenceType: 'OFFICIAL_PUBLIC_INSTITUTION_SITE',
    verificationNotes: 'Portail officiel d’entreprise publique vérifié sans relation commerciale AURUM.',
    notes: 'Référence publique vérifiée sans relation commerciale AURUM.',
  },

  // UNVERIFIED_PROSPECT — Realistic category leads requiring admin field/source confirmation before VERIFIED status
  {
    id: 'bd_pros_hotel_gombe',
    businessName: 'Prospect Hôtelier Boulevard du 30 Juin (À confirmer)',
    categoryCode: 'HOTELS_HOSPITALITY',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Gombe',
    publicAddress: 'Secteur Boulevard du 30 Juin, Gombe, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Établissement d’hébergement identifié pour vérification d’adresse, horaires d’accueil et site web officiel.',
    sourceUrl: null,
    notes: 'Prospect non vérifié — en attente de source URL officielle et validation administrateur.',
  },
  {
    id: 'bd_pros_rest_bandal',
    businessName: 'Prospect Restauration & Traiteur Bandalungwa (À confirmer)',
    categoryCode: 'RESTAURANTS',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Bandalungwa',
    publicAddress: 'Secteur Avenue Kasa-Vubu, Bandalungwa, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Point de restauration urbaine candidat à une confirmation d’existence et de menu public.',
    sourceUrl: null,
    notes: 'En attente de revue administrateur avant publication comme fiche vérifiée.',
  },
  {
    id: 'bd_pros_super_kintambo',
    businessName: 'Prospect Alimentation & Supermarché Kintambo Magasin (À confirmer)',
    categoryCode: 'SUPERMARKETS',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Kintambo',
    publicAddress: 'Périmètre Rond-Point Kintambo Magasin, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Commerce de distribution alimentaire identifié pour validation des rayons et horaires.',
    sourceUrl: null,
    notes: 'Coordonnées privées non collectées ; fiche soumise à vérification.',
  },
  {
    id: 'bd_pros_health_lingwala',
    businessName: 'Prospect Polyclinique Secteur Lingwala (À confirmer)',
    categoryCode: 'HEALTHCARE',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Lingwala',
    publicAddress: 'Secteur Avenue du 24 Novembre, Lingwala, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Structure de soins de proximité nécessitant vérification documentaire des agréments publics.',
    sourceUrl: null,
    notes: 'Doit être vérifié via registre officiel avant changement de statut.',
  },
  {
    id: 'bd_pros_real_ngaliema',
    businessName: 'Prospect Agence Foncière Ngaliema / Ma Campagne (À confirmer)',
    categoryCode: 'REAL_ESTATE',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Ngaliema',
    publicAddress: 'Secteur Ma Campagne, Ngaliema, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Cabinet de gestion locative et transaction immobilière en file de qualification B2B.',
    sourceUrl: null,
    notes: 'Prospect non vérifié.',
  },
  {
    id: 'bd_pros_tourism_maluku',
    businessName: 'Prospect Opérateur Excursions Fleuve Congo (À confirmer)',
    categoryCode: 'TOURISM',
    recordType: 'UNVERIFIED_PROSPECT',
    verificationStatus: 'PENDING_REVIEW',
    locationCommune: 'Ngaliema',
    publicAddress: 'Secteur Kinsuka / Rive du Fleuve, Kinshasa',
    websiteUrl: null,
    publicPhone: null,
    publicEmail: null,
    description: 'Opérateur de visites culturelles et croisières fluviales à qualifier.',
    sourceUrl: null,
    notes: 'Prospect en attente de source vérifiable.',
  },
];

function sanitizeDirText(val: unknown, maxLen = 500): string | null {
  if (typeof val !== 'string') return null;
  const cleaned = val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

function isValidHttpUrl(url: string | null): boolean {
  if (!url) return true;
  return /^https?:\/\/[^\s<>"']+\.[^\s<>"']+$/i.test(url);
}

function assertValidPublicVerificationEvidence(params: {
  recordType: BusinessRecordType;
  sourceUrl: string | null;
  evidenceType: string | null;
  verificationNotes: string | null;
}) {
  if (!params.sourceUrl) {
    throw Object.assign(
      new Error('A verifiable sourceUrl (http/https) is required before verifying a public directory record.'),
      { statusCode: 400 }
    );
  }
  const ev = String(params.evidenceType || '').trim().toUpperCase();
  if (!ev || ev === 'WEBSITE_URL' || !PUBLIC_VERIFICATION_EVIDENCE_TYPES.includes(ev as BusinessEvidenceType)) {
    throw Object.assign(
      new Error(
        `A website URL alone is not sufficient evidence for verified status. Provide evidenceType in: ${PUBLIC_VERIFICATION_EVIDENCE_TYPES.join(', ')}.`
      ),
      { statusCode: 400 }
    );
  }
  if (!params.verificationNotes || params.verificationNotes.trim().length < 10) {
    throw Object.assign(
      new Error('Recorded verificationNotes (minimum 10 characters) are mandatory for verified status.'),
      { statusCode: 400 }
    );
  }
}

function assertNoFalseClientRelationshipClaim(params: {
  recordType: BusinessRecordType;
  clientRelationshipClaimed?: unknown;
  description?: string | null;
  notes?: string | null;
  verificationNotes?: string | null;
}) {
  if (params.clientRelationshipClaimed === true) {
    throw Object.assign(
      new Error('Directory listings cannot claim an active AURUM client relationship without an onboarded commercial external_clients contract.'),
      { statusCode: 400 }
    );
  }
  const combined = [params.description || '', params.notes || '', params.verificationNotes || ''].join(' ').toLowerCase();
  if (
    /\b(client officiel d['’]aurum|partenaire officiel d['’]aurum|official aurum client|endorsed by aurum)\b/i.test(combined) &&
    !/\b(aucun|sans relation|ne constitue pas)\b/i.test(combined)
  ) {
    throw Object.assign(
      new Error('Public directory records must not represent a business or institution as an AURUM client or endorsement.'),
      { statusCode: 400 }
    );
  }
}

function normalizeNextReviewDate(raw: unknown, defaultDaysFromNow = 180): string | null {
  if (raw === null || raw === '') return null;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = new Date(raw.trim());
    if (!Number.isFinite(parsed.getTime())) {
      throw Object.assign(new Error('Invalid nextReviewAt date format.'), { statusCode: 400 });
    }
    return toSqlDateTime(parsed);
  }
  return toSqlDateTime(new Date(Date.now() + defaultDaysFromNow * 86400000));
}

export async function seedBusinessDirectory(executor: IDatabaseExecutor = db): Promise<{
  insertedCount: number;
  skippedCount: number;
  totalEntries: number;
}> {
  const nowSql = toSqlDateTime();
  const nextReviewDefault = toSqlDateTime(new Date(Date.now() + 180 * 86400000));
  let insertedCount = 0;
  let skippedCount = 0;

  for (const item of INITIAL_KINSHASA_DIRECTORY) {
    const existing = await executor.queryOne<any>(
      'SELECT id FROM business_directory WHERE id = ? OR LOWER(business_name) = ? LIMIT 1',
      [item.id, item.businessName.toLowerCase()]
    );
    if (existing) {
      skippedCount += 1;
      continue;
    }

    const evidenceType = item.evidenceType ?? null;
    const verificationNotes = item.verificationNotes ?? null;
    const nextReviewAt = item.verificationStatus === 'VERIFIED' ? nextReviewDefault : null;
    const reviewedBy = item.verificationStatus === 'VERIFIED' ? 'usr_admin' : null;

    await executor.execute(
      `INSERT INTO business_directory (
        id, business_name, category_code, record_type, verification_status,
        location_city, location_commune, public_address, website_url, public_phone,
        public_email, description, source_url, evidence_type, verification_notes,
        last_checked_at, next_review_at, notes, reviewed_by, reviewed_at, is_demo,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Kinshasa', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        item.id,
        item.businessName,
        item.categoryCode,
        item.recordType,
        item.verificationStatus,
        item.locationCommune,
        item.publicAddress,
        item.websiteUrl,
        item.publicPhone,
        item.publicEmail,
        item.description,
        item.sourceUrl,
        evidenceType,
        verificationNotes,
        item.verificationStatus === 'VERIFIED' ? nowSql : null,
        nextReviewAt,
        item.notes,
        reviewedBy,
        item.verificationStatus === 'VERIFIED' ? nowSql : null,
        nowSql,
        nowSql,
      ]
    );
    insertedCount += 1;
  }

  const totalRow = await executor.queryOne<any>(
    "SELECT COUNT(*) AS cnt FROM business_directory WHERE COALESCE(is_demo, 0) = 0 AND record_type != 'DEMO_BUSINESS'"
  );
  return {
    insertedCount,
    skippedCount,
    totalEntries: Number(totalRow?.cnt || 0),
  };
}

export async function queryBusinessDirectory(params: {
  includeAdminStatuses?: boolean;
  categoryCode?: string;
  recordType?: string;
  verificationStatus?: string;
  commune?: string;
  search?: string;
  page?: number;
  limit?: number;
}) {
  const page = Math.max(1, Number(params.page || 1) || 1);
  const limit = Math.min(100, Math.max(1, Number(params.limit || 24) || 24));
  const offset = (page - 1) * limit;

  let where = " WHERE COALESCE(is_demo, 0) = 0 AND record_type != 'DEMO_BUSINESS'";
  const sqlParams: any[] = [];

  if (!params.includeAdminStatuses) {
    where +=
      " AND verification_status = 'VERIFIED' AND record_type IN ('VERIFIED_PUBLIC_INSTITUTION', 'VERIFIED_PUBLIC_BUSINESS')";
  }

  if (params.categoryCode && params.categoryCode !== 'ALL') {
    where += ' AND category_code = ?';
    sqlParams.push(params.categoryCode.toUpperCase());
  }

  if (params.recordType && params.recordType !== 'ALL') {
    where += ' AND record_type = ?';
    sqlParams.push(params.recordType.toUpperCase());
  }

  if (params.verificationStatus && params.verificationStatus !== 'ALL') {
    where += ' AND verification_status = ?';
    sqlParams.push(params.verificationStatus.toUpperCase());
  }

  if (params.commune && params.commune !== 'ALL') {
    where += ' AND LOWER(COALESCE(location_commune, \'\')) = ?';
    sqlParams.push(params.commune.trim().toLowerCase());
  }

  if (params.search && params.search.trim()) {
    const q = `%${params.search.trim().toLowerCase()}%`;
    where +=
      ' AND (LOWER(business_name) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ? OR LOWER(COALESCE(location_commune, \'\')) LIKE ? OR LOWER(COALESCE(public_address, \'\')) LIKE ?)';
    sqlParams.push(q, q, q, q);
  }

  const countRow = await db.queryOne<any>(
    `SELECT COUNT(*) AS total FROM business_directory ${where}`,
    sqlParams
  );
  const total = Number(countRow?.total || 0);

  const items = await db.queryAll<any>(
    `SELECT * FROM business_directory ${where}
     ORDER BY CASE record_type
                WHEN 'VERIFIED_PUBLIC_INSTITUTION' THEN 0
                WHEN 'VERIFIED_PUBLIC_BUSINESS' THEN 1
                ELSE 2
              END,
              updated_at DESC, business_name ASC
     LIMIT ? OFFSET ?`,
    [...sqlParams, limit, offset]
  );

  const communesRows = await db.queryAll<any>(
    `SELECT DISTINCT location_commune
     FROM business_directory
     WHERE COALESCE(is_demo, 0) = 0
       AND record_type != 'DEMO_BUSINESS'
       AND location_commune IS NOT NULL
       AND location_commune != ''
     ORDER BY location_commune ASC`
  );

  const summaryRows = await db.queryAll<any>(
    `SELECT record_type, verification_status, COUNT(*) AS cnt
     FROM business_directory
     WHERE COALESCE(is_demo, 0) = 0 AND record_type != 'DEMO_BUSINESS'
     GROUP BY record_type, verification_status`
  );

  const categoryMap = new Map(DIRECTORY_CATEGORIES.map((c) => [c.code, c]));

  return {
    items: items.map((row) => ({
      ...row,
      categoryMeta: categoryMap.get(row.category_code) || null,
    })),
    categories: DIRECTORY_CATEGORIES,
    allowedEvidenceTypes: PUBLIC_VERIFICATION_EVIDENCE_TYPES,
    communes: communesRows.map((r) => r.location_commune),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
    summaryBreakdown: summaryRows.map((r) => ({
      recordType: r.record_type,
      verificationStatus: r.verification_status,
      count: Number(r.cnt || 0),
    })),
  };
}

export async function createDirectoryBusiness(params: {
  actorId: string;
  businessName: unknown;
  categoryCode: unknown;
  recordType: unknown;
  locationCommune?: unknown;
  publicAddress?: unknown;
  websiteUrl?: unknown;
  publicPhone?: unknown;
  publicEmail?: unknown;
  description?: unknown;
  sourceUrl?: unknown;
  evidenceType?: unknown;
  verificationNotes?: unknown;
  nextReviewAt?: unknown;
  clientRelationshipClaimed?: unknown;
  notes?: unknown;
}) {
  const businessName = sanitizeDirText(params.businessName, 200);
  const categoryCode = sanitizeDirText(params.categoryCode, 64)?.toUpperCase() || '';
  const rawType = (sanitizeDirText(params.recordType, 48) || 'UNVERIFIED_PROSPECT').toUpperCase();
  if (rawType === 'DEMO_BUSINESS') {
    throw Object.assign(new Error('Demo business directory records have been permanently disabled.'), { statusCode: 400 });
  }
  const recordType: BusinessRecordType =
    rawType === 'VERIFIED_PUBLIC_BUSINESS' || rawType === 'VERIFIED_PUBLIC_INSTITUTION'
      ? (rawType as BusinessRecordType)
      : 'UNVERIFIED_PROSPECT';

  if (!businessName || businessName.length < 3) {
    throw Object.assign(new Error('Business name must be at least 3 characters.'), { statusCode: 400 });
  }
  if (!DIRECTORY_CATEGORY_SET.has(categoryCode)) {
    throw Object.assign(new Error(`Invalid directory category '${categoryCode}'.`), { statusCode: 400 });
  }

  const websiteUrl = sanitizeDirText(params.websiteUrl, 450);
  const sourceUrl = sanitizeDirText(params.sourceUrl, 450);
  if (!isValidHttpUrl(websiteUrl)) {
    throw Object.assign(new Error('Website URL must start with http:// or https://.'), { statusCode: 400 });
  }
  if (!isValidHttpUrl(sourceUrl)) {
    throw Object.assign(new Error('Source URL must start with http:// or https://.'), { statusCode: 400 });
  }

  const description = sanitizeDirText(params.description, 1500);
  const notes = sanitizeDirText(params.notes, 1000);
  const rawEvidence = sanitizeDirText(params.evidenceType, 64);
  const evidenceType = rawEvidence ? rawEvidence.toUpperCase() : null;
  const verificationNotes = sanitizeDirText(params.verificationNotes, 1000);

  assertNoFalseClientRelationshipClaim({
    recordType,
    clientRelationshipClaimed: params.clientRelationshipClaimed,
    description,
    notes,
    verificationNotes,
  });

  if (recordType === 'VERIFIED_PUBLIC_INSTITUTION' || recordType === 'VERIFIED_PUBLIC_BUSINESS') {
    assertValidPublicVerificationEvidence({
      recordType,
      sourceUrl,
      evidenceType,
      verificationNotes,
    });
  } else if (evidenceType && !ALLOWED_EVIDENCE_TYPES.has(evidenceType) && evidenceType !== 'WEBSITE_URL') {
    throw Object.assign(new Error(`Unsupported evidenceType '${evidenceType}'.`), { statusCode: 400 });
  }

  const existing = await db.queryOne<any>(
    'SELECT id FROM business_directory WHERE LOWER(business_name) = ? LIMIT 1',
    [businessName.toLowerCase()]
  );
  if (existing) {
    throw Object.assign(new Error('A directory record with this business name already exists.'), { statusCode: 409 });
  }

  const verificationStatus: DirectoryVerificationStatus =
    recordType === 'UNVERIFIED_PROSPECT' ? 'PENDING_REVIEW' : 'VERIFIED';

  const nextReviewAt =
    verificationStatus === 'VERIFIED'
      ? normalizeNextReviewDate(params.nextReviewAt ?? undefined, 180)
      : normalizeNextReviewDate(params.nextReviewAt ?? null, 180);

  const id = generateId('bd_kin');
  const nowSql = toSqlDateTime();

  await db.transaction(async (trx) => {
    await trx.execute(
      `INSERT INTO business_directory (
        id, business_name, category_code, record_type, verification_status,
        location_city, location_commune, public_address, website_url, public_phone,
        public_email, description, source_url, evidence_type, verification_notes,
        last_checked_at, next_review_at, notes,
        reviewed_by, reviewed_at, is_demo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Kinshasa', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        id,
        businessName,
        categoryCode,
        recordType,
        verificationStatus,
        sanitizeDirText(params.locationCommune, 120) || 'Gombe',
        sanitizeDirText(params.publicAddress, 240),
        websiteUrl,
        sanitizeDirText(params.publicPhone, 64),
        sanitizeDirText(params.publicEmail, 240),
        description,
        sourceUrl,
        evidenceType,
        verificationNotes,
        verificationStatus === 'VERIFIED' ? nowSql : null,
        nextReviewAt,
        notes,
        verificationStatus === 'VERIFIED' ? params.actorId : null,
        verificationStatus === 'VERIFIED' ? nowSql : null,
        nowSql,
        nowSql,
      ]
    );

    await trx.execute(
      `INSERT INTO business_directory_events (id, business_id, actor_id, event_type, previous_status, new_status, evidence_type, source_url, notes)
       VALUES (?, ?, ?, 'CREATED', NULL, ?, ?, ?, ?)`,
      [
        generateId('bde'),
        id,
        params.actorId,
        verificationStatus,
        evidenceType,
        sourceUrl,
        verificationNotes || `Created as ${recordType}`,
      ]
    );
  });

  await logAudit(params.actorId, 'DIRECTORY_BUSINESS_CREATED', 'BUSINESS_DIRECTORY', id, {
    businessName,
    categoryCode,
    recordType,
    verificationStatus,
    evidenceType,
  });

  return db.queryOne<any>('SELECT * FROM business_directory WHERE id = ?', [id]);
}

export async function updateDirectoryBusiness(params: {
  id: string;
  actorId: string;
  businessName?: unknown;
  categoryCode?: unknown;
  recordType?: unknown;
  locationCommune?: unknown;
  publicAddress?: unknown;
  websiteUrl?: unknown;
  publicPhone?: unknown;
  publicEmail?: unknown;
  description?: unknown;
  sourceUrl?: unknown;
  evidenceType?: unknown;
  verificationNotes?: unknown;
  nextReviewAt?: unknown;
  clientRelationshipClaimed?: unknown;
  notes?: unknown;
}) {
  const existing = await db.queryOne<any>('SELECT * FROM business_directory WHERE id = ?', [params.id]);
  if (!existing || Number(existing.is_demo) === 1 || existing.record_type === 'DEMO_BUSINESS') {
    throw Object.assign(new Error('Directory record not found.'), { statusCode: 404 });
  }

  const nextName =
    params.businessName !== undefined
      ? sanitizeDirText(params.businessName, 200) || existing.business_name
      : existing.business_name;
  const nextCat =
    params.categoryCode !== undefined
      ? (sanitizeDirText(params.categoryCode, 64) || existing.category_code).toUpperCase()
      : existing.category_code;

  if (!DIRECTORY_CATEGORY_SET.has(nextCat)) {
    throw Object.assign(new Error(`Invalid directory category '${nextCat}'.`), { statusCode: 400 });
  }

  const nextWebsite =
    params.websiteUrl !== undefined ? sanitizeDirText(params.websiteUrl, 450) : existing.website_url;
  const nextSource =
    params.sourceUrl !== undefined ? sanitizeDirText(params.sourceUrl, 450) : existing.source_url;
  if (!isValidHttpUrl(nextWebsite) || !isValidHttpUrl(nextSource)) {
    throw Object.assign(new Error('URL fields must use http:// or https://.'), { statusCode: 400 });
  }

  const nextDescription =
    params.description !== undefined ? sanitizeDirText(params.description, 1500) : existing.description;
  const nextNotes =
    params.notes !== undefined ? sanitizeDirText(params.notes, 1000) : existing.notes;
  const nextEvidence =
    params.evidenceType !== undefined
      ? sanitizeDirText(params.evidenceType, 64)?.toUpperCase() || null
      : existing.evidence_type;
  const nextVerNotes =
    params.verificationNotes !== undefined
      ? sanitizeDirText(params.verificationNotes, 1000)
      : existing.verification_notes;
  const nextTypeRaw =
    params.recordType !== undefined
      ? sanitizeDirText(params.recordType, 48)?.toUpperCase() || existing.record_type
      : existing.record_type;
  if (nextTypeRaw === 'DEMO_BUSINESS') {
    throw Object.assign(new Error('Demo business directory records are permanently disabled.'), { statusCode: 400 });
  }
  const nextType: BusinessRecordType =
    nextTypeRaw === 'VERIFIED_PUBLIC_INSTITUTION' ||
    nextTypeRaw === 'VERIFIED_PUBLIC_BUSINESS' ||
    nextTypeRaw === 'UNVERIFIED_PROSPECT'
      ? (nextTypeRaw as BusinessRecordType)
      : existing.record_type;

  assertNoFalseClientRelationshipClaim({
    recordType: nextType,
    clientRelationshipClaimed: params.clientRelationshipClaimed,
    description: nextDescription,
    notes: nextNotes,
    verificationNotes: nextVerNotes,
  });

  let nextStatus = existing.verification_status;
  if (nextStatus === 'VERIFIED') {
    const validEvidence =
      nextSource &&
      nextEvidence &&
      PUBLIC_VERIFICATION_EVIDENCE_TYPES.includes(nextEvidence as BusinessEvidenceType) &&
      nextVerNotes &&
      nextVerNotes.trim().length >= 10;
    if (!validEvidence) {
      nextStatus = 'PENDING_REVIEW';
    }
  }

  const nextReviewAt =
    params.nextReviewAt !== undefined
      ? normalizeNextReviewDate(params.nextReviewAt)
      : existing.next_review_at;

  const nowSql = toSqlDateTime();
  await db.transaction(async (trx) => {
    await trx.execute(
      `UPDATE business_directory
       SET business_name = ?,
           category_code = ?,
           record_type = ?,
           verification_status = ?,
           location_commune = ?,
           public_address = ?,
           website_url = ?,
           public_phone = ?,
           public_email = ?,
           description = ?,
           source_url = ?,
           evidence_type = ?,
           verification_notes = ?,
           next_review_at = ?,
           notes = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        nextName,
        nextCat,
        nextType,
        nextStatus,
        params.locationCommune !== undefined ? sanitizeDirText(params.locationCommune, 120) : existing.location_commune,
        params.publicAddress !== undefined ? sanitizeDirText(params.publicAddress, 240) : existing.public_address,
        nextWebsite,
        params.publicPhone !== undefined ? sanitizeDirText(params.publicPhone, 64) : existing.public_phone,
        params.publicEmail !== undefined ? sanitizeDirText(params.publicEmail, 240) : existing.public_email,
        nextDescription,
        nextSource,
        nextEvidence,
        nextVerNotes,
        nextReviewAt,
        nextNotes,
        nowSql,
        params.id,
      ]
    );

    await trx.execute(
      `INSERT INTO business_directory_events (id, business_id, actor_id, event_type, previous_status, new_status, evidence_type, source_url, notes)
       VALUES (?, ?, ?, 'EDITED', ?, ?, ?, ?, ?)`,
      [
        generateId('bde'),
        params.id,
        params.actorId,
        existing.verification_status,
        nextStatus,
        nextEvidence,
        nextSource,
        'Updated directory metadata',
      ]
    );
  });

  await logAudit(params.actorId, 'DIRECTORY_BUSINESS_UPDATED', 'BUSINESS_DIRECTORY', params.id, {
    businessName: nextName,
    categoryCode: nextCat,
    recordType: nextType,
    verificationStatus: nextStatus,
  });

  return db.queryOne<any>('SELECT * FROM business_directory WHERE id = ?', [params.id]);
}

export async function decideDirectoryBusiness(params: {
  id: string;
  actorId: string;
  decision: 'VERIFY' | 'REJECT' | 'ARCHIVE' | 'REOPEN';
  notes?: unknown;
  sourceUrl?: unknown;
  evidenceType?: unknown;
  verificationNotes?: unknown;
  targetRecordType?: unknown;
  nextReviewAt?: unknown;
  clientRelationshipClaimed?: unknown;
}) {
  const existing = await db.queryOne<any>('SELECT * FROM business_directory WHERE id = ?', [params.id]);
  if (!existing || Number(existing.is_demo) === 1 || existing.record_type === 'DEMO_BUSINESS') {
    throw Object.assign(new Error('Directory record not found.'), { statusCode: 404 });
  }

  const decision = String(params.decision || '').toUpperCase();
  const cleanNotes = sanitizeDirText(params.notes, 1000) || '';
  const overrideSourceUrl = sanitizeDirText(params.sourceUrl, 450) || existing.source_url;
  const overrideEvidence = (sanitizeDirText(params.evidenceType, 64) || existing.evidence_type || '').toUpperCase() || null;
  const overrideVerNotes =
    sanitizeDirText(params.verificationNotes, 1000) ||
    (cleanNotes.length >= 10 ? cleanNotes : existing.verification_notes);

  if (!isValidHttpUrl(overrideSourceUrl)) {
    throw Object.assign(new Error('Source URL must start with http:// or https://.'), { statusCode: 400 });
  }

  let nextStatus: DirectoryVerificationStatus = existing.verification_status;
  let nextType: BusinessRecordType = existing.record_type;
  let nextReviewAt: string | null = existing.next_review_at || null;

  const requestedType = sanitizeDirText(params.targetRecordType, 48)?.toUpperCase();

  assertNoFalseClientRelationshipClaim({
    recordType: existing.record_type,
    clientRelationshipClaimed: params.clientRelationshipClaimed,
    notes: cleanNotes,
    verificationNotes: overrideVerNotes,
  });

  if (decision === 'VERIFY') {
    if (requestedType === 'VERIFIED_PUBLIC_INSTITUTION' || requestedType === 'VERIFIED_PUBLIC_BUSINESS') {
      nextType = requestedType;
    } else if (existing.record_type === 'UNVERIFIED_PROSPECT') {
      nextType = 'VERIFIED_PUBLIC_BUSINESS';
    }
    assertValidPublicVerificationEvidence({
      recordType: nextType,
      sourceUrl: overrideSourceUrl,
      evidenceType: overrideEvidence,
      verificationNotes: overrideVerNotes,
    });
    nextReviewAt = normalizeNextReviewDate(params.nextReviewAt ?? undefined, 180);
    nextStatus = 'VERIFIED';
  } else if (decision === 'REJECT') {
    if (cleanNotes.length < 5) {
      throw Object.assign(new Error('Rejection reason notes (min 5 chars) are required.'), { statusCode: 400 });
    }
    nextStatus = 'REJECTED';
  } else if (decision === 'ARCHIVE') {
    nextStatus = 'ARCHIVED';
  } else if (decision === 'REOPEN') {
    nextStatus = 'PENDING_REVIEW';
  } else {
    throw Object.assign(new Error('Decision must be VERIFY, REJECT, ARCHIVE, or REOPEN.'), { statusCode: 400 });
  }

  const nowSql = toSqlDateTime();
  await db.transaction(async (trx) => {
    await trx.execute(
      `UPDATE business_directory
       SET record_type = ?,
           verification_status = ?,
           source_url = ?,
           evidence_type = ?,
           verification_notes = COALESCE(?, verification_notes),
           notes = CASE WHEN ? != '' THEN ? ELSE notes END,
           last_checked_at = ?,
           next_review_at = ?,
           reviewed_by = ?,
           reviewed_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [
        nextType,
        nextStatus,
        overrideSourceUrl,
        overrideEvidence,
        overrideVerNotes,
        cleanNotes,
        cleanNotes,
        decision === 'VERIFY' ? nowSql : existing.last_checked_at,
        nextReviewAt,
        params.actorId,
        nowSql,
        nowSql,
        params.id,
      ]
    );

    await trx.execute(
      `INSERT INTO business_directory_events (id, business_id, actor_id, event_type, previous_status, new_status, evidence_type, source_url, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        generateId('bde'),
        params.id,
        params.actorId,
        `DECISION_${decision}`,
        existing.verification_status,
        nextStatus,
        overrideEvidence,
        overrideSourceUrl,
        cleanNotes || overrideVerNotes || `Status transitioned to ${nextStatus}`,
      ]
    );
  });

  await logAudit(params.actorId, `DIRECTORY_BUSINESS_${decision}`, 'BUSINESS_DIRECTORY', params.id, {
    previousStatus: existing.verification_status,
    newStatus: nextStatus,
    nextType,
    evidenceType: overrideEvidence,
  });

  return db.queryOne<any>('SELECT * FROM business_directory WHERE id = ?', [params.id]);
}

function parseCsvLines(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csvText[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

/**
 * Validated CSV importer:
 * - Parses and validates headers & rows
 * - NEVER silently verifies imported records (imported rows are queued as UNVERIFIED_PROSPECT / PENDING_REVIEW)
 * - Prevents duplicate entries and logs validation breakdown into `business_directory_import_batches`
 */
export async function importBusinessDirectoryCsv(params: {
  actorId: string;
  csvContent: string;
  sourceLabel?: string;
}) {
  const raw = typeof params.csvContent === 'string' ? params.csvContent.trim() : '';
  if (!raw) {
    throw Object.assign(new Error('CSV content cannot be empty.'), { statusCode: 400 });
  }
  const matrix = parseCsvLines(raw);
  if (matrix.length < 2) {
    throw Object.assign(new Error('CSV must include a header row and at least one data row.'), { statusCode: 400 });
  }
  if (matrix.length > 251) {
    throw Object.assign(new Error('CSV import is capped at 250 rows per batch.'), { statusCode: 400 });
  }

  const headers = matrix[0].map((h) => h.trim().toLowerCase());
  const idxOf = (aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const nameIdx = idxOf(['business_name', 'name', 'nom', 'entreprise']);
  const catIdx = idxOf(['category_code', 'category', 'categorie', 'secteur']);
  const typeIdx = idxOf(['record_type', 'type']);
  const communeIdx = idxOf(['location_commune', 'commune', 'location']);
  const addrIdx = idxOf(['public_address', 'address', 'adresse']);
  const webIdx = idxOf(['website_url', 'website', 'site_web']);
  const srcIdx = idxOf(['source_url', 'source']);
  const descIdx = idxOf(['description', 'desc']);
  const notesIdx = idxOf(['notes', 'note']);

  if (nameIdx === -1 || catIdx === -1) {
    throw Object.assign(
      new Error('CSV header must include business_name and category_code columns.'),
      { statusCode: 400 }
    );
  }

  const batchId = generateId('bd_imp');
  const nowSql = toSqlDateTime();
  const sourceLabel = sanitizeDirText(params.sourceLabel, 200) || 'CSV Upload';

  let queuedRows = 0;
  let rejectedRows = 0;
  let duplicateRows = 0;
  const rowErrors: Array<{ line: number; businessName: string; reason: string }> = [];
  const queuedIds: string[] = [];

  await db.transaction(async (trx) => {
    for (let r = 1; r < matrix.length; r++) {
      const cols = matrix[r];
      const lineNum = r + 1;
      const bName = sanitizeDirText(cols[nameIdx], 200);
      const bCat = (sanitizeDirText(cols[catIdx], 64) || '').toUpperCase();
      const rawType = (typeIdx >= 0 ? sanitizeDirText(cols[typeIdx], 40) : null)?.toUpperCase() || 'UNVERIFIED_PROSPECT';
      const websiteUrl = webIdx >= 0 ? sanitizeDirText(cols[webIdx], 450) : null;
      const sourceUrl = srcIdx >= 0 ? sanitizeDirText(cols[srcIdx], 450) : null;
      const commune = (communeIdx >= 0 ? sanitizeDirText(cols[communeIdx], 120) : null) || 'Gombe';
      const publicAddress = addrIdx >= 0 ? sanitizeDirText(cols[addrIdx], 240) : null;
      const description = descIdx >= 0 ? sanitizeDirText(cols[descIdx], 1500) : null;
      const notes = notesIdx >= 0 ? sanitizeDirText(cols[notesIdx], 1000) : null;

      if (!bName || bName.length < 3) {
        rejectedRows += 1;
        rowErrors.push({ line: lineNum, businessName: bName || '(empty)', reason: 'Business name < 3 chars' });
        continue;
      }
      if (!DIRECTORY_CATEGORY_SET.has(bCat)) {
        rejectedRows += 1;
        rowErrors.push({ line: lineNum, businessName: bName, reason: `Unknown category_code '${bCat}'` });
        continue;
      }
      if (!isValidHttpUrl(websiteUrl) || !isValidHttpUrl(sourceUrl)) {
        rejectedRows += 1;
        rowErrors.push({ line: lineNum, businessName: bName, reason: 'Invalid http(s) URL syntax' });
        continue;
      }

      const dup = await trx.queryOne<any>(
        'SELECT id FROM business_directory WHERE LOWER(business_name) = ? LIMIT 1',
        [bName.toLowerCase()]
      );
      if (dup) {
        duplicateRows += 1;
        rowErrors.push({ line: lineNum, businessName: bName, reason: 'Duplicate business_name already exists' });
        continue;
      }

      // Enforce review-queue discipline: CSV imports NEVER auto-verify or accept DEMO_BUSINESS rows.
      if (rawType === 'DEMO_BUSINESS') {
        rejectedRows += 1;
        rowErrors.push({ line: lineNum, businessName: bName, reason: 'DEMO_BUSINESS records are not permitted.' });
        continue;
      }
      const safeType: BusinessRecordType = 'UNVERIFIED_PROSPECT';
      const safeStatus: DirectoryVerificationStatus = 'PENDING_REVIEW';
      const id = generateId('bd_imp_item');

      await trx.execute(
        `INSERT INTO business_directory (
          id, business_name, category_code, record_type, verification_status,
          location_city, location_commune, public_address, website_url,
          description, source_url, notes, import_batch_id, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'Kinshasa', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [
          id,
          bName,
          bCat,
          safeType,
          safeStatus,
          commune,
          publicAddress,
          websiteUrl,
          description,
          sourceUrl,
          notes || `Imported via CSV batch ${batchId} — queued for manual verification`,
          batchId,
          nowSql,
          nowSql,
        ]
      );

      await trx.execute(
        `INSERT INTO business_directory_events (id, business_id, actor_id, event_type, previous_status, new_status, notes)
         VALUES (?, ?, ?, 'CSV_IMPORT_QUEUED', NULL, 'PENDING_REVIEW', ?)`,
        [generateId('bde'), id, params.actorId, `Batch ${batchId}: ${sourceLabel}`]
      );

      queuedIds.push(id);
      queuedRows += 1;
    }

    await trx.execute(
      `INSERT INTO business_directory_import_batches (
        id, imported_by, source_label, total_rows, queued_rows, rejected_rows, duplicate_rows, status, validation_report_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?)`,
      [
        batchId,
        params.actorId,
        sourceLabel,
        matrix.length - 1,
        queuedRows,
        rejectedRows,
        duplicateRows,
        JSON.stringify({ rowErrors }),
        nowSql,
      ]
    );
  });

  await logAudit(params.actorId, 'DIRECTORY_CSV_IMPORTED', 'BUSINESS_DIRECTORY_BATCH', batchId, {
    sourceLabel,
    totalRows: matrix.length - 1,
    queuedRows,
    rejectedRows,
    duplicateRows,
  });

  return {
    batchId,
    sourceLabel,
    totalRows: matrix.length - 1,
    queuedRows,
    rejectedRows,
    duplicateRows,
    queuedIds,
    rowErrors,
  };
}
