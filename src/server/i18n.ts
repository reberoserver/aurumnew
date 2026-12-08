import { Request, Response, NextFunction } from 'express';
import { MARKET_CONFIG, SupportedLanguage } from '../config/market.ts';

export type ServerLanguage = SupportedLanguage;

const SUPPORTED_LANG_SET = new Set<string>(['fr', 'en', 'ln']);

export function normalizeServerLanguage(raw?: unknown): ServerLanguage | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (SUPPORTED_LANG_SET.has(trimmed)) return trimmed as ServerLanguage;
  const primary = trimmed.split(/[-_]/)[0];
  if (SUPPORTED_LANG_SET.has(primary)) return primary as ServerLanguage;
  return null;
}

export function resolveRequestLang(req: Request & { user?: any }): ServerLanguage {
  const fromQuery = normalizeServerLanguage(req.query?.lang || req.query?.locale);
  if (fromQuery) return fromQuery;

  const fromHeader = normalizeServerLanguage(req.headers?.['x-aurum-lang']);
  if (fromHeader) return fromHeader;

  const fromProfile = normalizeServerLanguage(req.user?.profile?.preferred_language);
  if (fromProfile) return fromProfile;

  const acceptLang = typeof req.headers?.['accept-language'] === 'string' ? req.headers['accept-language'] : '';
  if (acceptLang) {
    const parts = acceptLang
      .split(',')
      .map((s) => s.trim().split(';')[0])
      .filter(Boolean);
    for (const part of parts) {
      const parsed = normalizeServerLanguage(part);
      if (parsed) return parsed;
    }
  }

  return MARKET_CONFIG.defaultLanguage;
}

const EXACT_EN_TO_FR: Record<string, string> = {
  'Authentication required. Please log in.': 'Authentification requise. Veuillez vous connecter.',
  'Authentication required': 'Authentification requise.',
  'Account suspended due to compliance review. Contact compliance@aurum.cd.':
    'Compte suspendu suite à un contrôle de conformité. Contactez compliance@aurum.cd.',
  'This account has been deactivated.': 'Ce compte a été désactivé.',
  'Account not active': 'Compte non actif.',
  'Please provide all required registration fields.': 'Veuillez renseigner tous les champs obligatoires d’inscription.',
  'Password must be at least 8 characters in length.': 'Le mot de passe doit contenir au moins 8 caractères.',
  'An account with this email address already exists.': 'Un compte avec cette adresse e-mail existe déjà.',
  'An account with this phone number already exists.': 'Un compte avec ce numéro de téléphone existe déjà.',
  'Email and password are required': 'L’adresse e-mail et le mot de passe sont obligatoires.',
  'Email and password are required.': 'L’adresse e-mail et le mot de passe sont obligatoires.',
  'Invalid email or password': 'Adresse e-mail ou mot de passe invalide.',
  'Invalid email or password.': 'Adresse e-mail ou mot de passe invalide.',
  'Both currentPassword and newPassword are required.':
    'Le mot de passe actuel et le nouveau mot de passe sont obligatoires.',
  'New password must differ from the current password.':
    'Le nouveau mot de passe doit être différent de l’ancien mot de passe.',
  'Password does not meet complexity requirements.':
    'Le mot de passe ne respecte pas les exigences de sécurité.',
  'Account not found.': 'Compte introuvable.',
  'Current password is incorrect.': 'Le mot de passe actuel est incorrect.',
  'Password updated and credential rotation requirement cleared.':
    'Mot de passe mis à jour et exigence de rotation des identifiants levée.',
  'Email address successfully verified.': 'Adresse e-mail vérifiée avec succès.',
  'Mobile phone number successfully verified.': 'Numéro de téléphone mobile vérifié avec succès.',
  'Logged out successfully.': 'Déconnexion réussie.',
  'Selected membership plan not found': 'Formule d’adhésion sélectionnée introuvable.',
  'No active subscription found to cancel': 'Aucun abonnement actif trouvé à annuler.',
  'Subscription auto-renewal has been cancelled. Your access remains active until the end of the billing period.':
    'Le renouvellement automatique de l’abonnement a été annulé. Votre accès reste actif jusqu’à la fin de la période facturée.',
  'Member wallet not found.': 'Portefeuille membre introuvable.',
  'Demo accounts are permanently disabled.': 'Les comptes de démonstration sont définitivement désactivés.',
  'Demo accounts are permanently disabled on AURUM.': 'Les comptes de démonstration sont définitivement désactivés sur AURUM.',
  'Only USD deposits are supported.': 'Seuls les dépôts en USD sont pris en charge.',
  'Task not found': 'Mission introuvable.',
  'Task not found.': 'Mission introuvable.',
  'Task not available for assignment': 'Mission indisponible pour acceptation.',
  'Task is not published to the marketplace.': 'Cette mission n’est pas publiée sur la place de marché.',
  'You are already assigned to this task.': 'Vous êtes déjà assigné à cette mission.',
  'This task has reached its maximum funded assignment capacity.':
    'Cette mission a atteint sa capacité maximale d’assignations financées.',
  'This task submission deadline has expired.': 'La date limite de soumission de cette mission est expirée.',
  'Task assigned successfully. Please complete and submit before the deadline.':
    'Mission acceptée avec succès. Veuillez la compléter et la soumettre avant l’échéance.',
  'Assignment abandoned and slot released cleanly.': 'Mission abandonnée et place libérée.',
  'Assignment not found': 'Assignation introuvable.',
  'Please provide detailed submission notes explaining your completed work (minimum 15 characters).':
    'Veuillez fournir des notes détaillées décrivant le travail réalisé (minimum 15 caractères).',
  'Work submitted successfully! Quality reviewers will inspect your submission.':
    'Travail soumis avec succès ! Nos réviseurs qualité vont examiner votre soumission.',
  'Work has already been submitted for this assignment.':
    'Un livrable a déjà été soumis pour cette assignation.',
  'Active paid membership is required to accept live funded tasks.':
    'Une adhésion payante active est requise pour accepter des missions financées.',
  'Please supply all required task creation fields.':
    'Veuillez remplir tous les champs obligatoires de création de mission.',
  'Task created, fully funded from verified company reserves, and published to marketplace.':
    'Mission créée, financée depuis les réserves vérifiées de l’entreprise et publiée sur la place de marché.',
  'A clear cancellation reason (minimum 5 characters) is required.':
    'Un motif d’annulation clair (minimum 5 caractères) est requis.',
  'Submission not found': 'Soumission introuvable.',
  'Prohibited: You cannot review or approve your own task submission.':
    'Interdit : vous ne pouvez pas réviser ou approuver votre propre soumission.',
  'Valid verdict (APPROVED, REJECTED, or REVISION_REQUESTED) and feedback explanation are required.':
    'Un verdict valide (APPROVED, REJECTED ou REVISION_REQUESTED) et un commentaire explicatif sont requis.',
  'Valid verdict and feedback are required.': 'Un verdict valide et un commentaire sont requis.',
  'Submission flagged for fraud investigation.': 'Soumission signalée pour enquête anti-fraude.',
  'Please explain the grounds for your dispute appeal in detail (minimum 20 characters).':
    'Veuillez expliquer en détail les motifs de votre réclamation (minimum 20 caractères).',
  'Submission record not found': 'Enregistrement de soumission introuvable.',
  'An appeal has already been lodged for this submission.':
    'Un recours a déjà été déposé pour cette soumission.',
  'Your dispute has been registered. An administrative supervisor will re-examine the evidence.':
    'Votre réclamation a été enregistrée. Un superviseur administratif réexaminera les preuves.',
  'Payout batch not found': 'Lot de paiement introuvable.',
  'Payout batch approved by Finance Administrator. Authorized for Friday disbursement execution.':
    'Lot de paiement approuvé par l’Administrateur Finance. Autorisé pour l’exécution du vendredi.',
  'A valid Mobile Money phone number is required before requesting a withdrawal.':
    'Un numéro Mobile Money valide est requis avant de demander un retrait.',
  'Withdrawal request not found.': 'Demande de retrait introuvable.',
  'Withdrawal cancelled and reserved balance restored.':
    'Retrait annulé et solde réservé restitué.',
  'Adjustment request rejected.': 'Demande d’ajustement rejetée.',
  'Adjustment approved by secondary administrator and posted to ledger.':
    'Ajustement approuvé par un second administrateur et comptabilisé au grand livre.',
  'Wallet adjustment request not found.': 'Demande d’ajustement introuvable.',
  'Rejection notes (at least 5 characters) are required.':
    'Les notes de rejet (au moins 5 caractères) sont requises.',
  'A clear rejection reason (minimum 5 characters) is required.':
    'Un motif de rejet clair (minimum 5 caractères) est requis.',
  'Uncertain payout reconciliation requires investigation notes (minimum 8 characters).':
    'Un rapprochement de paiement incertain nécessite des notes d’enquête (minimum 8 caractères).',
  'The provided referral code is invalid or inactive.':
    'Le code de parrainage fourni est invalide ou inactif.',
  'Please complete all required client registration fields.':
    'Veuillez remplir tous les champs obligatoires d’inscription entreprise.',
  'Please enter a valid client email address.': 'Veuillez saisir une adresse e-mail client valide.',
  'An external client with this email address already exists.':
    'Une entreprise cliente avec cette adresse e-mail existe déjà.',
  'Invalid status': 'Statut invalide.',
  'Invalid KYC status': 'Statut KYC invalide.',
  'Language preference updated.': 'Préférence de langue mise à jour.',
  'Directory business record not found.': 'Fiche annuaire introuvable.',
  'Invalid or unsupported language code. Supported languages: fr, en, ln.':
    'Code de langue invalide ou non pris en charge. Langues supportées : fr, en, ln.',
  'This account is not registered as an External Business Client. Please use the standard Member/Admin sign-in.':
    'Ce compte n’est pas enregistré comme Entreprise Cliente. Veuillez utiliser la connexion Membre / Admin.',
  'External client profile missing.': 'Profil entreprise client introuvable.',
  'External client profile not found.': 'Profil entreprise client introuvable.',
  'External client accounts cannot access member wallet, subscription, or worker marketplace endpoints.':
    'Les comptes entreprises clientes ne peuvent pas accéder aux fonctionnalités portefeuille membre, adhésion ou place de marché.',
  'External client accounts cannot purchase member subscriptions. Use the Client Portal funding workflow.':
    'Les comptes entreprises clientes ne peuvent pas acheter d’adhésion membre. Utilisez le portail financement entreprise.',
  'External client accounts cannot accept member marketplace tasks.':
    'Les comptes entreprises clientes ne peuvent pas accepter de missions membres.',
  'Transaction amount must be a valid integer value.': 'Le montant de la transaction doit être un nombre entier valide.',
  'Transaction amount must be strictly positive.': 'Le montant de la transaction doit être strictement positif.',
  'Adjustment amount must be non-zero.': 'Le montant de l’ajustement ne peut pas être nul.',
  'Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment.':
    'La connexion Google n’est pas encore configurée sur ce serveur.',
  'Missing authorization code or state parameter from Google callback.':
    'Code d’autorisation ou paramètre d’état manquant lors du retour Google.',
  'Google Sign-In was cancelled before completion.': 'La connexion Google a été annulée avant son terme.',
  'Invalid or expired Google authentication state. Please try again.':
    'État d’authentification Google invalide ou expiré. Veuillez réessayer.',
  'Unsupported statement format. Use \'pdf\' or \'csv\'.':
    'Format de relevé non pris en charge. Utilisez « pdf » ou « csv ».',
  'Access denied: you can only view statements for your own member wallet.':
    'Accès refusé : vous pouvez uniquement consulter les relevés de votre propre portefeuille.',
  'Access denied: you cannot download another member wallet statement.':
    'Accès refusé : vous ne pouvez pas télécharger le relevé d’un autre membre.',
  'Department not found.': 'Département introuvable.',
  'Cannot assign staff to an inactive department.': 'Impossible d’affecter du personnel à un département inactif.',
  'Valid department code and name are required.': 'Un code et un nom de département valides sont requis.',
  'A department with this code or name already exists.': 'Un département avec ce code ou ce nom existe déjà.',
  'Designated department manager must be an active user.': 'Le responsable désigné du département doit être un utilisateur actif.',
  'Designated manager must be an active user.': 'Le responsable désigné doit être un utilisateur actif.',
  'A staff member cannot be their own supervisor.': 'Un membre du personnel ne peut pas être son propre superviseur.',
  'Designated supervisor must be an active user.': 'Le superviseur désigné doit être un utilisateur actif.',
  'A clear audit reason (min 3 characters) is required for department assignment.':
    'Un motif d’audit clair (min. 3 caractères) est requis pour l’affectation départementale.',
  'Self-modification denied: you cannot alter your own organizational department or privilege scope.':
    'Auto-modification refusée : vous ne pouvez pas modifier votre propre département ou périmètre de privilèges.',
  'Failed to load departments.': 'Échec du chargement des départements.',
  'Failed to create department.': 'Échec de la création du département.',
  'Failed to update department.': 'Échec de la mise à jour du département.',
  'Failed to assign user department.': 'Échec de l’affectation du département.',
};

const EXACT_FR_TO_EN: Record<string, string> = {};
for (const [en, fr] of Object.entries(EXACT_EN_TO_FR)) {
  EXACT_FR_TO_EN[fr] = en;
}

const REGEX_EN_TO_FR: Array<[RegExp, string]> = [
  [
    /^Account is temporarily locked due to excessive failed attempts\. Please retry in (\d+) minutes\.$/,
    'Compte temporairement verrouillé suite à trop de tentatives échouées. Veuillez réessayer dans $1 minute(s).',
  ],
  [
    /^Account is temporarily locked\. Please retry in (\d+) minutes\.$/,
    'Compte temporairement verrouillé. Veuillez réessayer dans $1 minute(s).',
  ],
  [
    /^Too many login attempts from this network\. Please retry in (\d+) seconds\.$/,
    'Trop de tentatives de connexion depuis ce réseau. Veuillez réessayer dans $1 seconde(s).',
  ],
  [
    /^Minimum withdrawal request is (.+)\.$/,
    'Le montant minimum de retrait est de $1.',
  ],
  [
    /^Withdrawal request (.+) reserved cleanly\.$/,
    'Demande de retrait $1 réservée avec succès.',
  ],
  [
    /^Member status updated to ([A-Z_]+)$/,
    'Statut du membre mis à jour vers $1.',
  ],
  [
    /^KYC updated to ([A-Z_]+)$/,
    'Statut KYC mis à jour vers $1.',
  ],
  [
    /^Submission marked as ([A-Z_]+)\. Member notified and ledger updated\.$/,
    'Soumission marquée comme $1. Membre notifié et grand livre mis à jour.',
  ],
  [
    /^Company task cancelled and (.+) unspent reserve returned to company funding allocation\.$/,
    'Mission entreprise annulée et réserve non utilisée de $1 restituée à l’allocation.',
  ],
  [
    /^Friday ([A-Z]+) payout batch generated and pre-reconciled\. Pending Finance Administrator review & approval\.$/,
    'Lot de paiement du vendredi ($1) généré et pré-rapproché. En attente de validation par l’Administrateur Finance.',
  ],
  [
    /^Disbursement complete\. (\d+) disbursements settled \((.+)\)\.$/,
    'Décaissement terminé. $1 paiements réglés ($2).',
  ],
  [
    /^Insufficient spendable wallet balance: (.+) available vs (.+) required(.*)$/,
    'Solde disponible insuffisant : $1 disponibles contre $2 requis$3',
  ],
  [
    /^Insufficient available client funding balance \((.+) available, (.+) required\)\.$/,
    'Solde de financement client disponible insuffisant ($1 disponibles, $2 requis).',
  ],
  [
    /^Forbidden\. Requires one of roles: (.+)$/,
    'Accès refusé. Rôle requis parmi : $1',
  ],
  [
    /^You have reached your concurrent assignment limit of (\d+) tasks for your (.+)\. Please complete or submit pending tasks before accepting new ones\.$/,
    'Vous avez atteint la limite de $1 missions simultanées pour votre formule $2. Veuillez terminer vos missions en cours avant d’en accepter d’autres.',
  ],
];

const REGEX_FR_TO_EN: Array<[RegExp, string]> = [
  [
    /^Compte temporairement verrouillé.*(\d+) minute\(s\)\.$/,
    'Account is temporarily locked due to excessive failed attempts. Please retry in $1 minutes.',
  ],
  [
    /^Vous devez disposer d’un compte vérifié.*/,
    'Please verify your account before proceeding.',
  ],
];

export function translateServerMessage(rawText: string, lang: ServerLanguage): string {
  if (!rawText || typeof rawText !== 'string') return rawText;
  const text = rawText.trim();
  if (!text) return rawText;

  if (lang === 'en') {
    if (EXACT_FR_TO_EN[text]) return EXACT_FR_TO_EN[text];
    for (const [pattern, replacement] of REGEX_FR_TO_EN) {
      if (pattern.test(text)) return text.replace(pattern, replacement);
    }
    return rawText;
  }

  // For 'fr' and 'ln' (French is administrative fallback when exact LN backend phrasing isn't specified)
  if (EXACT_EN_TO_FR[text]) return EXACT_EN_TO_FR[text];
  for (const [pattern, replacement] of REGEX_EN_TO_FR) {
    if (pattern.test(text)) return text.replace(pattern, replacement);
  }
  return rawText;
}

export function serverI18nMiddleware(req: Request & { user?: any }, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
      const lang = resolveRequestLang(req);
      if (typeof body.error === 'string') {
        body.error = translateServerMessage(body.error, lang);
      }
      if (typeof body.message === 'string') {
        body.message = translateServerMessage(body.message, lang);
      }
    }
    return originalJson(body);
  }) as any;
  next();
}

function hasNonEmptyText(val: unknown): boolean {
  return typeof val === 'string' && val.trim().length > 0;
}

export type LocalizedRowResult<T extends Record<string, any>> = T & {
  translationStatus: 'AVAILABLE' | 'MISSING_EN';
  translationMissing: boolean;
  translationSourceLang: 'fr' | 'en';
  missingTranslationFields: string[];
  [key: string]: any;
};

export function localizeCategoryRow<T extends Record<string, any>>(row: T, lang: ServerLanguage): LocalizedRowResult<T> {
  if (!row) return row as LocalizedRowResult<T>;
  const isEn = lang === 'en';
  const missingFields: string[] = [];
  if (isEn) {
    if (!hasNonEmptyText(row.name_en)) missingFields.push('name');
    if (hasNonEmptyText(row.description_fr || row.description) && !hasNonEmptyText(row.description_en)) {
      missingFields.push('description');
    }
  }
  const translationMissing = isEn && missingFields.length > 0;
  const name = isEn
    ? row.name_en || row.name_fr || row.name
    : row.name_fr || row.name || row.name_en;
  const description = isEn
    ? row.description_en || row.description_fr || row.description
    : row.description_fr || row.description || row.description_en;
  return {
    ...row,
    name,
    description,
    name_fr: row.name_fr || row.name,
    name_en: row.name_en || null,
    translationStatus: translationMissing ? 'MISSING_EN' : 'AVAILABLE',
    translationMissing,
    translationSourceLang: isEn && !hasNonEmptyText(row.name_en) ? 'fr' : isEn ? 'en' : 'fr',
    missingTranslationFields: missingFields,
  };
}

function parseJsonArraySafe(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function localizePlanRow<T extends Record<string, any>>(row: T, lang: ServerLanguage): LocalizedRowResult<T> {
  if (!row) return row as LocalizedRowResult<T>;
  const isEn = lang === 'en';
  const featuresFr = parseJsonArraySafe(row.features_fr_json ?? row.features_json ?? row.features);
  const featuresEn = parseJsonArraySafe(row.features_en_json ?? row.features_json ?? row.features);
  const missingFields: string[] = [];
  if (isEn) {
    if (!hasNonEmptyText(row.name_en)) missingFields.push('name');
    if (hasNonEmptyText(row.description_fr || row.description) && !hasNonEmptyText(row.description_en)) {
      missingFields.push('description');
    }
    if (featuresFr.length > 0 && featuresEn.length === 0) missingFields.push('features');
  }
  const translationMissing = isEn && missingFields.length > 0;
  return {
    ...row,
    name: isEn ? row.name_en || row.name_fr || row.name : row.name_fr || row.name || row.name_en,
    description: isEn
      ? row.description_en || row.description_fr || row.description
      : row.description_fr || row.description || row.description_en,
    features: isEn ? (featuresEn.length ? featuresEn : featuresFr) : (featuresFr.length ? featuresFr : featuresEn),
    features_fr: featuresFr,
    features_en: featuresEn,
    name_fr: row.name_fr || row.name,
    name_en: row.name_en || null,
    translationStatus: translationMissing ? 'MISSING_EN' : 'AVAILABLE',
    translationMissing,
    translationSourceLang: isEn && missingFields.includes('name') ? 'fr' : isEn ? 'en' : 'fr',
    missingTranslationFields: missingFields,
  };
}

export function localizeCampaignRow<T extends Record<string, any>>(row: T, lang: ServerLanguage): LocalizedRowResult<T> {
  if (!row) return row as LocalizedRowResult<T>;
  const isEn = lang === 'en';
  const missingFields: string[] = [];
  if (isEn) {
    if (!hasNonEmptyText(row.name_en)) missingFields.push('name');
    if (hasNonEmptyText(row.description_fr || row.description) && !hasNonEmptyText(row.description_en)) {
      missingFields.push('description');
    }
  }
  const translationMissing = isEn && missingFields.length > 0;
  return {
    ...row,
    name: isEn ? row.name_en || row.name_fr || row.name : row.name_fr || row.name || row.name_en,
    description: isEn
      ? row.description_en || row.description_fr || row.description
      : row.description_fr || row.description || row.description_en,
    name_fr: row.name_fr || row.name,
    name_en: row.name_en || null,
    description_fr: row.description_fr || row.description || null,
    description_en: row.description_en || null,
    translationStatus: translationMissing ? 'MISSING_EN' : 'AVAILABLE',
    translationMissing,
    translationSourceLang: isEn && missingFields.includes('name') ? 'fr' : isEn ? 'en' : 'fr',
    missingTranslationFields: missingFields,
  };
}

export function localizeTaskRow<T extends Record<string, any>>(row: T, lang: ServerLanguage): LocalizedRowResult<T> {
  if (!row) return row as LocalizedRowResult<T>;
  const isEn = lang === 'en';
  const missingFields: string[] = [];
  if (isEn) {
    if (!hasNonEmptyText(row.title_en)) missingFields.push('title');
    if (hasNonEmptyText(row.description_fr || row.description) && !hasNonEmptyText(row.description_en)) {
      missingFields.push('description');
    }
    if (hasNonEmptyText(row.instructions_fr || row.instructions) && !hasNonEmptyText(row.instructions_en)) {
      missingFields.push('instructions');
    }
  }
  const translationMissing = isEn && missingFields.length > 0;

  const pick = (base: string) =>
    isEn
      ? row[`${base}_en`] || row[`${base}_fr`] || row[base]
      : row[`${base}_fr`] || row[base] || row[`${base}_en`];

  const fundingSourceName =
    row.funding_source_name === 'AURUM Verified Task' && !isEn
      ? 'Mission vérifiée AURUM'
      : row.funding_source_name;

  const categoryName = isEn
    ? row.category_name_en || row.category_name_fr || row.category_name
    : row.category_name_fr || row.category_name || row.category_name_en;

  return {
    ...row,
    title: pick('title'),
    description: pick('description'),
    instructions: pick('instructions'),
    required_qualifications: pick('required_qualifications'),
    evidence_requirements: pick('evidence_requirements'),
    deliverable_summary: pick('deliverable_summary'),
    submission_format: pick('submission_format'),
    review_criteria: pick('review_criteria'),
    category_name: categoryName,
    funding_source_name: fundingSourceName,
    location_city:
      row.location_city === 'À distance · RDC' && isEn
        ? 'Remote · DRC'
        : row.location_city === 'Remote · DRC' && !isEn
          ? 'À distance · RDC'
          : row.location_city,
    translationStatus: translationMissing ? 'MISSING_EN' : 'AVAILABLE',
    translationMissing,
    translationSourceLang: isEn && missingFields.includes('title') ? 'fr' : isEn ? 'en' : 'fr',
    missingTranslationFields: missingFields,
  };
}

const NOTIF_EXACT_EN_TO_FR: Record<string, string> = {
  'Membership Activated!': 'Adhésion activée !',
  'Membership Payment Reversed': 'Paiement d’adhésion annulé',
  'Prepaid Client Deposit Verified': 'Dépôt prépayé client vérifié',
  'Prepaid Deposit Reversed by Provider': 'Dépôt prépayé annulé par le fournisseur',
  'Deposit Reversal Requires Compliance Review': 'Annulation de dépôt soumise à révision conformité',
  'Client Task Completed': 'Mission client terminée',
  'Task Submission Rejected': 'Soumission de mission rejetée',
  'Submission Revision Requested': 'Révision de soumission demandée',
  '10% Referral Commission': 'Commission de parrainage 10 %',
  'Referral Commission Reversal Pending': 'Annulation de commission de parrainage en attente',
  'Finance Review: Commission Reversal Pending': 'Revue Finance : annulation de commission en attente',
  'Pending Commission Reversal Settled': 'Annulation de commission en attente réglée',
  'Commission Reversal Request Rejected': 'Demande d’annulation de commission rejetée',
  'Wallet Temporarily Frozen': 'Portefeuille temporairement gelé',
  'Wallet Unfrozen': 'Portefeuille dégelé',
  'Referral Bonus Approved': 'Bonus de parrainage approuvé',
  'Referral Bonus Paid': 'Bonus de parrainage versé',
};

const NOTIF_EXACT_FR_TO_EN: Record<string, string> = {};
for (const [en, fr] of Object.entries(NOTIF_EXACT_EN_TO_FR)) {
  NOTIF_EXACT_FR_TO_EN[fr] = en;
}

const NOTIF_EXACT_TO_LN: Record<string, string> = {
  'Membership Activated!': 'Abonema epelisami!',
  'Membership Payment Reversed': 'Futi ya abonema ezongisami',
  'Prepaid Client Deposit Verified': 'Mbongo ya client etalelami mpe endimami',
  'Prepaid Deposit Reversed by Provider': 'Mbongo ya client ezongisami na fournisseur',
  'Deposit Reversal Requires Compliance Review': 'Bozongisi mbongo esengeli botaleli ya mibeko',
  'Client Task Completed': 'Mosala ya client esili',
  'Task Submission Rejected': 'Mosala oyo etindami eboyami',
  'Submission Revision Requested': 'Botalisi ya mosala esengami',
  '10% Referral Commission': 'Komision ya bobengi 10%',
  'Referral Commission Reversal Pending': 'Bozongisi komision ya bobengi ezali kozela',
  'Finance Review: Commission Reversal Pending': 'Botaleli ya Finance: bozongisi komision ezali kozela',
  'Pending Commission Reversal Settled': 'Bozongisi komision esalami',
  'Commission Reversal Request Rejected': 'Bosengi ya bozongisi komision eboyami',
  'Wallet Temporarily Frozen': 'Portefeuille ekangami mpo na ntango moke',
  'Wallet Unfrozen': 'Portefeuille efungwami',
  'Referral Bonus Approved': 'Bonisi ya bobengi endimami',
  'Referral Bonus Paid': 'Bonisi ya bobengi efutama',
};

export function translateNotificationTitle(title: string, lang: ServerLanguage): string {
  const s = String(title || '').trim();
  if (!s) return s;

  if (lang === 'en') {
    if (NOTIF_EXACT_FR_TO_EN[s]) return NOTIF_EXACT_FR_TO_EN[s];
    if (/^Mission approuvée ! \((.+)\)$/.test(s)) {
      return s.replace(/^Mission approuvée ! \((.+)\)$/, 'Task Approved! ($1)');
    }
    if (/^Retrait demandé \((.+)\)$/.test(s)) {
      return s.replace(/^Retrait demandé \((.+)\)$/, 'Withdrawal Requested ($1)');
    }
    if (/^Retrait refusé et restitué \((.+)\)$/.test(s)) {
      return s.replace(/^Retrait refusé et restitué \((.+)\)$/, 'Withdrawal Declined & Restored ($1)');
    }
    if (/^Retrait complété \((.+)\)$/.test(s)) {
      return s.replace(/^Retrait complété \((.+)\)$/, 'Withdrawal Completed ($1)');
    }
    if (/^Paiement du vendredi réglé ! \((.+)\)$/.test(s)) {
      return s.replace(/^Paiement du vendredi réglé ! \((.+)\)$/, 'Friday Payout Settled! ($1)');
    }
    if (/^Portefeuille crédité \(\+(.+)\)$/.test(s)) {
      return s.replace(/^Portefeuille crédité \(\+(.+)\)$/, 'Wallet Credited (+$1)');
    }
    return s;
  }

  if (lang === 'ln') {
    const enTitle = NOTIF_EXACT_FR_TO_EN[s] || s;
    if (NOTIF_EXACT_TO_LN[enTitle]) return NOTIF_EXACT_TO_LN[enTitle];
    if (/^Task Approved! \((.+)\)$/.test(s)) {
      return s.replace(/^Task Approved! \((.+)\)$/, 'Mosala endimami! ($1)');
    }
    if (/^Withdrawal Requested \((.+)\)$/.test(s)) {
      return s.replace(/^Withdrawal Requested \((.+)\)$/, 'Kobimisa mbongo esengami ($1)');
    }
    if (/^Withdrawal Declined & Restored \((.+)\)$/.test(s)) {
      return s.replace(/^Withdrawal Declined & Restored \((.+)\)$/, 'Kobimisa eboyami mpe ezongisami ($1)');
    }
    if (/^Withdrawal Completed \((.+)\)$/.test(s)) {
      return s.replace(/^Withdrawal Completed \((.+)\)$/, 'Kobimisa mbongo esili ($1)');
    }
    if (/^Friday Payout Settled! \((.+)\)$/.test(s)) {
      return s.replace(/^Friday Payout Settled! \((.+)\)$/, 'Lifuti ya Mokolo ya Mitano esalami! ($1)');
    }
    if (/^Wallet Credited \(\+(.+)\)$/.test(s)) {
      return s.replace(/^Wallet Credited \(\+(.+)\)$/, 'Portefeuille ebakisami (+$1)');
    }
    return s;
  }

  if (NOTIF_EXACT_EN_TO_FR[s]) return NOTIF_EXACT_EN_TO_FR[s];
  if (/^Task Approved! \((.+)\)$/.test(s)) {
    return s.replace(/^Task Approved! \((.+)\)$/, 'Mission approuvée ! ($1)');
  }
  if (/^Withdrawal Requested \((.+)\)$/.test(s)) {
    return s.replace(/^Withdrawal Requested \((.+)\)$/, 'Retrait demandé ($1)');
  }
  if (/^Withdrawal Declined & Restored \((.+)\)$/.test(s)) {
    return s.replace(/^Withdrawal Declined & Restored \((.+)\)$/, 'Retrait refusé et restitué ($1)');
  }
  if (/^Withdrawal Completed \((.+)\)$/.test(s)) {
    return s.replace(/^Withdrawal Completed \((.+)\)$/, 'Retrait complété ($1)');
  }
  if (/^Friday Payout Settled! \((.+)\)$/.test(s)) {
    return s.replace(/^Friday Payout Settled! \((.+)\)$/, 'Paiement du vendredi réglé ! ($1)');
  }
  if (/^Wallet Credited \(\+(.+)\)$/.test(s)) {
    return s.replace(/^Wallet Credited \(\+(.+)\)$/, 'Portefeuille crédité (+$1)');
  }
  return s;
}

export function translateNotificationMessage(message: string, lang: ServerLanguage): string {
  const s = String(message || '').trim();
  if (!s) return s;

  if (lang === 'en') {
    return s;
  }

  if (lang === 'ln') {
    const lnPatterns: Array<[RegExp, string]> = [
      [
        /^Your (.+) membership is now active via Wallet Balance \((.+)\) for (\d+) days\.$/,
        'Abonema na yo $1 ekómi kosala na nzela ya Portefeuille ($2) mpo na mikolo $3.',
      ],
      [
        /^Your (.+) membership is now active via Pesapal Card Checkout for (\d+) days\.$/,
        'Abonema na yo $1 ekómi kosala na nzela ya karte Pesapal mpo na mikolo $2.',
      ],
      [
        /^Your submission for "(.+)" was approved by reviewer\. Funds credited to your available balance for Friday payout\.$/,
        'Mosala na yo "$1" endimami na motali. Mbongo ebakisami na solde na yo mpo na lifuti ya Mokolo ya Mitano.',
      ],
      [
        /^Your submission for "(.+)" was rejected\. Reviewer feedback: (.+)\. You may lodge an appeal from your dashboard\.$/,
        'Mosala na yo "$1" eboyami. Makanisi ya motali: $2. Okoki kosala bosengi na tableau na yo.',
      ],
      [
        /^Reviewer requested revisions for "(.+)": (.+)$/,
        'Motali asengi obongisa "$1": $2',
      ],
      [
        /^Your withdrawal request (.+) for (.+) to (.+) has been reserved and queued for finance approval\.$/,
        'Bosengi na yo ya kobimisa mbongo $1 ya $2 na $3 ebombami mpe ezali kozela ndingisa ya Finance.',
      ],
      [
        /^Withdrawal (.+) was declined \((.+)\)\. Your reserved funds have been fully restored to your available balance\.$/,
        'Kobimisa mbongo $1 eboyami ($2). Mbongo na yo ezongisami mobimba na solde na yo.',
      ],
      [
        /^Your withdrawal (.+) of (.+) to (.+) has been verified and settled\. External Ref: (.+)$/,
        'Kobimisa mbongo $1 ya $2 na $3 etalelami mpe efutama. Ref ya libanda: $4',
      ],
      [
        /^Your Friday payout of (.+) to (.+) has been verified and settled\. Ref: (.+)$/,
        'Lifuti na yo ya Mokolo ya Mitano ya $1 na $2 etalelami mpe efutama. Ref: $3',
      ],
      [
        /^(Withdrawable credit|Promotional credit \(non-withdrawable\)) of (.+) was posted \((.+)\)\. Ref: (.+)$/,
        'Kredi ya $2 ebakisami na portefeuille na yo ($3). Ref: $4',
      ],
      [
        /^Your wallet withdrawals and debits have been paused pending review\. Reason: (.+)\. Historical statements remain accessible\.$/,
        'Kobimisa mbongo na portefeuille na yo ekangami mpo na ntango moke. Ntina: $1.',
      ],
    ];
    for (const [re, rep] of lnPatterns) {
      if (re.test(s)) return s.replace(re, rep);
    }
    return s;
  }

  const patterns: Array<[RegExp, string]> = [
    [
      /^Your (.+) membership is now active via Wallet Balance \((.+)\) for (\d+) days\.$/,
      'Votre adhésion $1 est désormais active via votre solde portefeuille ($2) pour $3 jours.',
    ],
    [
      /^Your (.+) membership is now active via Pesapal Card Checkout for (\d+) days\.$/,
      'Votre adhésion $1 est désormais active via paiement carte Pesapal pour $2 jours.',
    ],
    [
      /^Your card payment \((.+)\) was reversed and the associated subscription was cancelled\.$/,
      'Votre paiement par carte ($1) a été annulé et l’abonnement associé a été résilié.',
    ],
    [
      /^Your prepaid deposit of (.+) \(Ref: (.+)\) has been verified via Pesapal and credited to your funding account\.$/,
      'Votre dépôt prépayé de $1 (Réf : $2) a été vérifié via Pesapal et crédité sur votre compte de financement.',
    ],
    [
      /^Your submission for "(.+)" was approved by reviewer\. Funds credited to your available balance for Friday payout\.$/,
      'Votre soumission pour « $1 » a été approuvée par un réviseur. Les fonds ont été crédités sur votre solde disponible pour le paiement du vendredi.',
    ],
    [
      /^Your submission for "(.+)" was rejected\. Reviewer feedback: (.+)\. You may lodge an appeal from your dashboard\.$/,
      'Votre soumission pour « $1 » a été rejetée. Commentaire du réviseur : $2. Vous pouvez déposer un recours depuis votre tableau de bord.',
    ],
    [
      /^Reviewer requested revisions for "(.+)": (.+)$/,
      'Le réviseur a demandé des révisions pour « $1 » : $2',
    ],
    [
      /^Your withdrawal request (.+) for (.+) to (.+) has been reserved and queued for finance approval\.$/,
      'Votre demande de retrait $1 de $2 vers $3 a été réservée et mise en file d’attente pour validation financière.',
    ],
    [
      /^Withdrawal (.+) was declined \((.+)\)\. Your reserved funds have been fully restored to your available balance\.$/,
      'Le retrait $1 a été refusé ($2). Vos fonds réservés ont été intégralement restitués sur votre solde disponible.',
    ],
    [
      /^Your withdrawal (.+) of (.+) to (.+) has been verified and settled\. External Ref: (.+)$/,
      'Votre retrait $1 de $2 vers $3 a été vérifié et réglé. Réf. externe : $4',
    ],
    [
      /^Your Friday payout of (.+) to (.+) has been verified and settled\. Ref: (.+)$/,
      'Votre paiement du vendredi de $1 vers $2 a été vérifié et réglé. Réf. : $3',
    ],
    [
      /^Withdrawable credit of (.+) was posted \((.+)\)\. Ref: (.+)$/,
      'Un crédit retirable de $1 a été enregistré ($2). Réf. : $3',
    ],
    [
      /^Promotional credit \(non-withdrawable\) of (.+) was posted \((.+)\)\. Ref: (.+)$/,
      'Un crédit promotionnel (non retirable) de $1 a été enregistré ($2). Réf. : $3',
    ],
    [
      /^Your wallet withdrawals and debits have been paused pending review\. Reason: (.+)\. Historical statements remain accessible\.$/,
      'Les retraits et débits de votre portefeuille ont été suspendus pendant la vérification. Motif : $1. Vos relevés historiques restent accessibles.',
    ],
    [
      /^Your dual-control reversal request \((.+)\) for commission (.+) was rejected\. Notes: (.+)$/,
      'Votre demande d’annulation en double contrôle ($1) pour la commission $2 a été rejetée. Notes : $3',
    ],
  ];

  for (const [re, rep] of patterns) {
    if (re.test(s)) return s.replace(re, rep);
  }
  return s;
}

export function localizeNotificationRow<T extends Record<string, any>>(row: T, lang: ServerLanguage): T {
  if (!row) return row;
  return {
    ...row,
    title: translateNotificationTitle(row.title, lang),
    message: translateNotificationMessage(row.message, lang),
  };
}

export function renderLocalizedEmailHtml(payload: {
  lang: ServerLanguage;
  recipientName: string;
  template: 'PAYOUT_SETTLED' | 'MEMBERSHIP_ACTIVATED' | 'SUBMISSION_APPROVED' | 'WALLET_CREDITED';
  amountFormatted?: string;
  reference?: string;
  planName?: string;
  taskTitle?: string;
}): { subject: string; html: string; text: string } {
  const lang = payload.lang || 'fr';
  const esc = (v: string) =>
    String(v || '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
  const name = esc(payload.recipientName || (lang === 'en' ? 'Member' : lang === 'ln' ? 'Mosangani' : 'Membre'));
  const amt = esc(payload.amountFormatted || '');
  const ref = esc(payload.reference || '');
  const plan = esc(payload.planName || '');
  const task = esc(payload.taskTitle || '');

  let subject = '';
  let headline = '';
  let body = '';
  let footer = '';

  if (lang === 'en') {
    footer = 'AURUM Operations · Kinshasa, DRC · This is an automated ledger notice.';
    if (payload.template === 'PAYOUT_SETTLED') {
      subject = `AURUM Payout Settled (${amt})`;
      headline = 'Withdrawal Settlement Confirmed';
      body = `Hello ${name}, your withdrawal of ${amt} has been settled. Reference: ${ref}.`;
    } else if (payload.template === 'MEMBERSHIP_ACTIVATED') {
      subject = `AURUM Membership Active — ${plan}`;
      headline = 'Membership Plan Activated';
      body = `Hello ${name}, your ${plan} membership (${amt}) is now active. Reference: ${ref}.`;
    } else if (payload.template === 'SUBMISSION_APPROVED') {
      subject = `AURUM Submission Approved (+${amt})`;
      headline = 'Quality Review Approved';
      body = `Hello ${name}, your submission for "${task}" was approved and ${amt} was credited.`;
    } else {
      subject = `AURUM Wallet Credited (+${amt})`;
      headline = 'Wallet Credit Posted';
      body = `Hello ${name}, a credit of ${amt} was posted to your wallet. Reference: ${ref}.`;
    }
  } else if (lang === 'ln') {
    footer = 'AURUM Operations · Kinshasa, RDC · Mokanda oyo etindami na masini.';
    if (payload.template === 'PAYOUT_SETTLED') {
      subject = `AURUM Lifuti esalami (${amt})`;
      headline = 'Kobimisa mbongo endimami';
      body = `Mbote ${name}, bosengi na yo ya ${amt} esalami. Referansi: ${ref}.`;
    } else if (payload.template === 'MEMBERSHIP_ACTIVATED') {
      subject = `AURUM Abonema epelisami — ${plan}`;
      headline = 'Abonema ekómi kosala';
      body = `Mbote ${name}, abonema na yo ${plan} (${amt}) ekómi kosala. Referansi: ${ref}.`;
    } else if (payload.template === 'SUBMISSION_APPROVED') {
      subject = `AURUM Mosala endimami (+${amt})`;
      headline = 'Botaleli ya QA elongi';
      body = `Mbote ${name}, mosala na yo "${task}" endimami mpe ${amt} ebakisami.`;
    } else {
      subject = `AURUM Portefeuille ebakisami (+${amt})`;
      headline = 'Kredi ebakisami na portefeuille';
      body = `Mbote ${name}, kredi ya ${amt} ebakisami na portefeuille na yo. Referansi: ${ref}.`;
    }
  } else {
    footer = 'AURUM Opérations · Kinshasa, RDC · Ceci est une notification automatique du grand livre.';
    if (payload.template === 'PAYOUT_SETTLED') {
      subject = `AURUM Paiement réglé (${amt})`;
      headline = 'Règlement de retrait confirmé';
      body = `Bonjour ${name}, votre retrait de ${amt} a été réglé. Référence : ${ref}.`;
    } else if (payload.template === 'MEMBERSHIP_ACTIVATED') {
      subject = `AURUM Adhésion activée — ${plan}`;
      headline = 'Formule d’adhésion activée';
      body = `Bonjour ${name}, votre adhésion ${plan} (${amt}) est désormais active. Référence : ${ref}.`;
    } else if (payload.template === 'SUBMISSION_APPROVED') {
      subject = `AURUM Soumission approuvée (+${amt})`;
      headline = 'Revue qualité approuvée';
      body = `Bonjour ${name}, votre soumission pour « ${task} » a été approuvée et ${amt} ont été crédités.`;
    } else {
      subject = `AURUM Portefeuille crédité (+${amt})`;
      headline = 'Crédit de portefeuille enregistré';
      body = `Bonjour ${name}, un crédit de ${amt} a été enregistré sur votre portefeuille. Référence : ${ref}.`;
    }
  }

  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"/><title>${esc(subject)}</title></head><body style="font-family:system-ui,sans-serif;background:#0c121e;color:#e2e8f0;padding:24px"><div style="max-width:520px;margin:0 auto;background:#101827;border:1px solid #334155;border-radius:12px;padding:24px"><h1 style="margin:0 0 12px;font-size:18px;color:#e7c985">${esc(headline)}</h1><p style="margin:0 0 16px;font-size:14px;line-height:1.5">${body}</p><hr style="border:none;border-top:1px solid #1e293b;margin:16px 0"/><p style="margin:0;font-size:12px;color:#94a3b8">${esc(footer)}</p></div></body></html>`;
  return { subject, html, text: `${headline}\n\n${body}\n\n${footer}` };
}

export function renderGoogleCallbackHtml(payload: {
  type: 'AURUM_GOOGLE_AUTH_SUCCESS' | 'AURUM_GOOGLE_AUTH_ERROR';
  token?: string;
  error?: string;
  isNewUser?: boolean;
  lang?: ServerLanguage;
}): string {
  const lang = payload.lang || 'fr';
  const isEn = lang === 'en';
  const isLn = lang === 'ln';
  const safeJson = JSON.stringify({
    type: payload.type,
    token: payload.token,
    error: payload.error,
    isNewUser: payload.isNewUser,
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');

  const isSuccess = payload.type === 'AURUM_GOOGLE_AUTH_SUCCESS';
  const heading = isSuccess
    ? isEn
      ? 'Google Sign-In Complete'
      : isLn
        ? 'Bokɔti na Google esalami'
        : 'Connexion Google réussie'
    : isEn
      ? 'Google Sign-In Could Not Be Completed'
      : isLn
        ? 'Bokɔti na Google ekokaki te'
        : 'Impossible de finaliser la connexion Google';

  const bodyMsg = isSuccess
    ? isEn
      ? 'Returning you to AURUM now...'
      : isLn
        ? 'Kozonga na AURUM sikoyo...'
        : 'Retour vers AURUM en cours...'
    : translateServerMessage(String(payload.error || 'Authentication failed.'), lang).replace(
        /[<>&"']/g,
        (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch] || ch)
      );

  const closeLabel = isEn ? 'Close Window' : isLn ? 'Kanga lininisa' : 'Fermer la fenêtre';

  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${heading} — AURUM</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0c121e; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 24px; }
    .card { max-width: 420px; width: 100%; background: #101827; border: 1px solid #334155; border-radius: 12px; padding: 24px; text-align: center; }
    .badge { width: 36px; height: 36px; margin: 0 auto 12px; border-radius: 8px; background: linear-gradient(135deg,#e7c985,#b89345); color: #0c121e; font-weight: 800; display: flex; align-items: center; justify-content: center; }
    h1 { font-size: 16px; margin: 0 0 8px; color: #ffffff; }
    p { font-size: 13px; color: ${isSuccess ? '#94a3b8' : '#fca5a5'}; margin: 0 0 16px; line-height: 1.5; }
    button { background: #1e293b; color: #e2e8f0; border: 1px solid #475569; border-radius: 8px; padding: 8px 14px; font-size: 12px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">A</div>
    <h1>${heading}</h1>
    <p>${bodyMsg}</p>
    <button type="button" onclick="window.close()">${closeLabel}</button>
  </div>
  <script>
    (function () {
      var payload = ${safeJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, '*');
          window.close();
          return;
        }
      } catch (e) {}
      try {
        if (payload.type === 'AURUM_GOOGLE_AUTH_SUCCESS' && payload.token) {
          localStorage.setItem('aurum_session_token', payload.token);
          window.location.replace('/?google_auth=success');
          return;
        }
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}
