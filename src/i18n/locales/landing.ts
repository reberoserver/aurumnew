import type { SupportedLanguage } from '../../config/market.ts';

export const LANDING_LOCALE: Record<SupportedLanguage, Record<string, string>> = {
  fr: {
    'landing.eyebrow': 'Kinshasa · République Démocratique du Congo',
    'landing.heroTitle': 'Missions structurées et paiements vérifiés pour les professionnels en RDC.',
    'landing.heroSubtitle':
      'AURUM connecte les entreprises actives à Kinshasa et en RDC avec des membres vérifiés pour des enquêtes terrain, la vérification de données et des contrôles qualité rémunérés en dollars américains (USD).',
    'landing.ctaStart': 'Créer un compte membre',
    'landing.ctaExplore': 'Explorer les 10 catégories',
    'landing.ctaClient': 'Publier des missions (Entreprise)',
    'landing.stat1Value': '10',
    'landing.stat1Label': 'Catégories de missions actives',
    'landing.stat2Value': 'USD ($)',
    'landing.stat2Label': 'Devise opérationnelle unique',
    'landing.stat3Value': 'Kinshasa',
    'landing.stat3Label': 'Lancement opérationnel · +243',
    'landing.stat4Value': 'Vendredi',
    'landing.stat4Label': 'Cycle hebdomadaire de règlement',
    'landing.heroBadgeCity': 'Lancement Kinshasa · Gombe',
    'landing.heroBadgeDesc':
      'Grand livre immuable en USD ($), missions vérifiées et règlements hebdomadaires du vendredi.',
    'landing.workflowTitle': 'Un cycle rigoureux de la mission au règlement',
    'landing.workflowSubtitle':
      'Chaque mission publiée est adossée à une allocation budgétaire vérifiée avant sa mise en ligne, puis contrôlée manuellement avant toute écriture portefeuille.',
    'landing.step1Title': '1. Choisir une mission',
    'landing.step1Desc':
      'Filtrez par commune de Kinshasa, mode de travail (terrain, à distance ou hybride) et niveau de difficulté.',
    'landing.step2Title': '2. Soumettre des preuves',
    'landing.step2Desc':
      'Renseignez les livrables requis, liens vérifiables et observations terrain structurées.',
    'landing.step3Title': '3. Contrôle Qualité indépendant',
    'landing.step3Desc':
      'Nos réviseurs valident la conformité, demandent des précisions si nécessaire ou approuvent le crédit.',
    'landing.step4Title': '4. Règlement audité',
    'landing.step4Desc':
      'Les gains validés alimentent le grand livre immuable et la file de paiement du vendredi.',
    'landing.categoriesTitle': '10 domaines de missions calibrés pour Kinshasa',
    'landing.categoriesSubtitle':
      'Découvrez les 10 catégories de missions rémunérées en USD et leur processus complet de validation qualité avant paiement.',
    'landing.previewTasksCount': '{{count}} tâches',
    'landing.showcaseFieldTag': 'TERRAIN KINSHASA',
    'landing.showcaseFieldTitle': 'Gombe, Limete & Ngaliema',
    'landing.showcaseFieldDesc':
      'Relevés de prix de détail, vérification de points marchands et enquêtes de proximité avec preuves horodatées.',
    'landing.showcaseFieldRange': '5,00 $ – 25,00 $ USD / mission',
    'landing.showcaseDigitalTag': 'DIGITAL & LINGALA / FR',
    'landing.showcaseDigitalTitle': 'QA Mobile, Web & Traduction',
    'landing.showcaseDigitalDesc':
      'Tests d’applications Android, classification de reçus commerciaux en USD et adaptation terminologique français / lingala.',
    'landing.showcaseDigitalRange': '4,00 $ – 20,00 $ USD / mission',
    'landing.pricingTitle': 'Accès membre et transparence des paiements RDC',
    'landing.pricingSubtitle':
      'Tarification transparente en USD et statut réel de chaque canal de paiement en République Démocratique du Congo.',
    'landing.planPopular': 'Recommandé',
    'landing.planPeriodDays': '/ {{days}}j',
    'landing.planActivateCta': 'Activer via Carte USD (Pesapal)',
    'landing.planActivateWalletCta': 'Activer via Portefeuille USD',
    'landing.paymentTruthTitle': 'État réel des canaux de paiement (RDC)',
    'landing.paymentTruthSubtitle':
      'Transparence technique exacte : toutes les opérations actives s’exécutent en USD ($) ; aucun canal Mobile Money RDC ni CDF passerelle n’est prétendu actif sans agrément vérifié.',
    'landing.paymentOperational': 'Opérationnel',
    'landing.paymentTemporarilyUnavailable': 'Temporairement indisponible',
    'landing.paymentPendingLiveUsd': 'En attente de vérification USD live',
    'landing.paymentPending': 'En attente d’approbation passerelle',
    'landing.paymentManualTreasury': 'Trésorerie manuelle USD',
    'landing.channel.PESAPAL_USD_CARD.label': 'Pesapal v3 — Visa / Mastercard International (USD)',
    'landing.channel.PESAPAL_USD_CARD.notes':
      'Intégration Pesapal v3 configurée en USD ; la vérification par transaction réelle en production reste requise avant confirmation live.',
    'landing.channel.PESAPAL_USD_CARD.notesUnavailable':
      'Temporairement indisponible : les paiements par carte Pesapal sont suspendus pour le moment. L’historique des paiements existants reste intact.',
    'landing.channel.MPESA_DRC_USD.label': 'Vodacom M-Pesa RDC (USD)',
    'landing.channel.MPESA_DRC_USD.notes':
      'NON VÉRIFIÉ / NON ACTIVÉ : approbation directe de l’agrégateur Mobile Money et vérification de règlement USD requises.',
    'landing.channel.ORANGE_MONEY_DRC_USD.label': 'Orange Money RDC (USD)',
    'landing.channel.ORANGE_MONEY_DRC_USD.notes':
      'NON VÉRIFIÉ / NON ACTIVÉ : approbation directe de l’agrégateur Mobile Money et vérification de règlement USD requises.',
    'landing.channel.AIRTEL_MONEY_DRC_USD.label': 'Airtel Money RDC (USD)',
    'landing.channel.AIRTEL_MONEY_DRC_USD.notes':
      'NON VÉRIFIÉ / NON ACTIVÉ : approbation directe de l’agrégateur Mobile Money et vérification de règlement USD requises.',
    'landing.channel.MANUAL_TREASURY_USD.label': 'Règlement manuel audité RDC (File Trésorerie USD)',
    'landing.channel.MANUAL_TREASURY_USD.notes':
      'File de décaissement manuelle en USD à double contrôle avec référence de paiement externe obligatoire.',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.label': 'Archives historiques CDF / RWF & journaux historiques',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.notes':
      'Conservés en lecture seule pour le rapprochement comptable historique ; jamais convertis ni mélangés avec les soldes USD.',
    'landing.testimonialQuote':
      '« La traçabilité des audits terrain à Gombe, Limete et Ngaliema nous permet de valider nos relevés commerciaux avec des preuves horodatées et un budget suivi au centime près. »',
    'landing.testimonialAuthor': 'Chancelle Mbemba',
    'landing.testimonialRole': 'Analyste Opérations · Kinshasa, RDC',
    'landing.faqTitle': 'Questions Fréquentes (RDC)',
    'landing.faq1.q': 'Comment accéder aux missions rémunérées en USD sur AURUM ?',
    'landing.faq1.a':
      'Créez un compte membre, complétez votre profil et votre vérification KYC, puis activez une formule d’adhésion USD (par solde portefeuille ou carte Pesapal) pour postuler aux missions publiées par les entreprises ou financées par la réserve AURUM.',
    'landing.faq1.aWalletOnly':
      'Créez un compte membre, complétez votre profil et votre vérification KYC, puis activez une formule d’adhésion USD via votre solde portefeuille disponible pour postuler aux missions financées en USD (le paiement par carte Pesapal est temporairement indisponible).',
    'landing.faq2.q': 'Quels canaux de paiement sont réellement actifs pour la RDC ?',
    'landing.faq2.a':
      'Les cartes Visa/Mastercard en USD via Pesapal et la file de trésorerie manuelle auditée en USD à Kinshasa sont opérationnelles. En revanche, Vodacom M-Pesa RDC, Orange Money RDC, Airtel Money RDC et Pesapal en CDF restent désactivés / en attente d’approbation passerelle.',
    'landing.faq2.aWalletOnly':
      'La file de trésorerie manuelle auditée en USD à Kinshasa et l’activation d’adhésion via le solde portefeuille sont opérationnelles. Les paiements par carte Pesapal sont temporairement indisponibles, et Mobile Money RDC reste en attente d’approbation passerelle.',
    'landing.faq3.q': 'Comment sont gérés l’USD opérationnel et les archives historiques CDF / RWF ?',
    'landing.faq3.a':
      'Toutes les nouvelles opérations (adhésions, dépôts, missions, parrainages et retraits) utilisent exclusivement le dollar américain (USD). Les anciens enregistrements historiques en CDF et RWF restent conservés intacts en lecture seule pour l’audit, sans conversion silencieuse.',
    'landing.faq4.q': 'Pourquoi les missions réelles exigent-elles un budget vérifié avant publication ?',
    'landing.faq4.a':
      'Conformément aux garde-fous anti-pyramide d’AURUM, aucune mission réelle ne peut être publiée sans réserve d’entreprise autorisée ou dépôt client vérifié. Les cotisations d’abonnement ne financent jamais les paiements des tâches.',
    'landing.bottomCtaTitle': 'Démarrez sur la place de marché AURUM Kinshasa',
  },

  ln: {
    'landing.eyebrow': 'Kinshasa · Republiki ya Kongó Demokratiki',
    'landing.heroTitle': 'Misala ya malamu mpe lifuti ya solo mpo na bato ya mosala na RDC.',
    'landing.heroSubtitle':
      'AURUM ekangisaka bakompani ya Kinshasa mpe RDC na basali oyo batalami malamu mpo na bolukiluki na nzela, botali ba données mpe misala ya qualité na ba dollars américains (USD).',
    'landing.ctaStart': 'Fungola compte ya mosali',
    'landing.ctaExplore': 'Tala bituluku 10 ya misala',
    'landing.ctaClient': 'Tinda misala (Kompani)',
    'landing.stat1Value': '10',
    'landing.stat1Label': 'Bituluku ya misala',
    'landing.stat2Value': 'USD ($)',
    'landing.stat2Label': 'Mbongo ya mosala na RDC',
    'landing.stat3Value': 'Kinshasa',
    'landing.stat3Label': 'Engumba ya ebandeli · +243',
    'landing.stat4Value': 'Mokolo ya mitano',
    'landing.stat4Label': 'Mokolo ya kofuta pɔsɔ na pɔsɔ',
    'landing.heroBadgeCity': 'Kinshasa · Gombe',
    'landing.heroBadgeDesc':
      'Buku ya mbongo na USD ($), misala etalami malamu mpe lifuti ya mokolo ya mitano.',
    'landing.workflowTitle': 'Ndenge mosala ekendaka kino lifuti',
    'landing.workflowSubtitle':
      'Mosala nyonso ebombaka mbongo na yango liboso ebima, mpe etalamaka liboso ya kotia mbongo na porte-monnaie.',
    'landing.step1Title': '1. Pona mosala',
    'landing.step1Desc':
      'Pona commune na Kinshasa, lolenge ya mosala (na nzela, na ndako to nyonso mibale) mpe bozito na yango.',
    'landing.step2Title': '2. Tinda bilembeteli',
    'landing.step2Desc':
      'Tinda makambo oyo basengi, ba liens ya solo mpe makambo oyo omoni na mosala.',
    'landing.step3Title': '3. Botali ya Qualité',
    'landing.step3Desc':
      'Batali balukaka soki mosala esalemi malamu, basengaka kobongisa to bandimaka lifuti.',
    'landing.step4Title': '4. Lifuti ya sikisiki',
    'landing.step4Desc':
      'Lifuti endimami ekotaka na buku ya mbongo mpe na molongo ya kofuta mokolo ya mitano.',
    'landing.categoriesTitle': 'Bituluku 10 ya misala mpo na Kinshasa',
    'landing.categoriesSubtitle':
      'Tala bituluku 10 ya misala ya lifuti na USD mpe ndenge botali QA esalemaka liboso ya kofuta.',
    'landing.previewTasksCount': 'Misala {{count}}',
    'landing.showcaseFieldTag': 'NA NZELA KINSHASA',
    'landing.showcaseFieldTitle': 'Gombe, Limete & Ngaliema',
    'landing.showcaseFieldDesc':
      'Kotanga ntalo na magazini, kotala ba points ya koteka mpe bolukiluki na ba communes.',
    'landing.showcaseFieldRange': '$5.00 – $25.00 USD / mosala',
    'landing.showcaseDigitalTag': 'NUMÉRIQUE & LINGALA / FR',
    'landing.showcaseDigitalTitle': 'QA Mobile, Web & Bobongoli',
    'landing.showcaseDigitalDesc':
      'Komeka ba applications Android, kokabola ba reçus na USD mpe bobongoli français / lingala.',
    'landing.showcaseDigitalRange': '$4.00 – $20.00 USD / mosala',
    'landing.pricingTitle': 'Bokoti ya mosali mpe polele ya lifuti na RDC',
    'landing.pricingSubtitle': 'Ntalo ya polele na USD mpe ezaleli ya solo ya nzela mokomoko ya mbongo na RDC.',
    'landing.planPopular': 'Eponami mingi',
    'landing.planPeriodDays': '/ mikolo {{days}}',
    'landing.planActivateCta': 'Futa na Carte USD (Pesapal)',
    'landing.planActivateWalletCta': 'Futa na Porte-monnaie USD',
    'landing.paymentTruthTitle': 'Ezaleli ya solo ya ba nzela ya lifuti (RDC)',
    'landing.paymentTruthSubtitle':
      'Polele ya solo : misala nyonso ezali na USD ($) ; Mobile Money RDC ezali naino kozela ndingisa ya passerelle mpe Pesapal USD ezali kozela bondimi ya transaction ya solo.',
    'landing.paymentOperational': 'Ezali kosala',
    'landing.paymentTemporarilyUnavailable': 'Ekangami mwa moke',
    'landing.paymentPendingLiveUsd': 'Ezali kozela bondimi ya USD live',
    'landing.paymentPending': 'Ezali kozela ndingisa ya passerelle',
    'landing.paymentManualTreasury': 'Trésorerie manuelle USD',
    'landing.channel.PESAPAL_USD_CARD.label': 'Pesapal v3 — Visa / Mastercard (USD)',
    'landing.channel.PESAPAL_USD_CARD.notes':
      'Ebongisami na USD na Pesapal v3, kasi ezali naino kozela bondimi ya transaction ya solo na production.',
    'landing.channel.PESAPAL_USD_CARD.notesUnavailable':
      'Ekangami mwa moke sikoyo : kofuta na carte Pesapal etelemisami mpo na ntango oyo. Istware ya mbongo ya kala ebatelami.',
    'landing.channel.MPESA_DRC_USD.label': 'Vodacom M-Pesa RDC (USD)',
    'landing.channel.MPESA_DRC_USD.notes': 'Ezali kozela ndingisa ya agrégateur RDC mpe bondimi ya USD.',
    'landing.channel.ORANGE_MONEY_DRC_USD.label': 'Orange Money RDC (USD)',
    'landing.channel.ORANGE_MONEY_DRC_USD.notes': 'Ezali kozela ndingisa ya agrégateur RDC mpe bondimi ya USD.',
    'landing.channel.AIRTEL_MONEY_DRC_USD.label': 'Airtel Money RDC (USD)',
    'landing.channel.AIRTEL_MONEY_DRC_USD.notes': 'Ezali kozela ndingisa ya agrégateur RDC mpe bondimi ya USD.',
    'landing.channel.MANUAL_TREASURY_USD.label': 'Kofuta na Trésorerie ya Kinshasa (USD)',
    'landing.channel.MANUAL_TREASURY_USD.notes': 'Kofuta na USD na bolandi malamu mpe preuve ya mbongo.',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.label': 'Ba comptes ya kala CDF / RWF & Pesapal ya kala',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.notes': 'Ebombami kaka mpo na botali ya kala ; ebongolamaka to esanganaka na USD te.',
    'landing.testimonialQuote':
      '« Bolandi malamu ya misala na Gombe, Limete mpe Ngaliema esalisaka biso tondima ba rapports na bilembeteli ya solo mpe mbongo etalami malamu. »',
    'landing.testimonialAuthor': 'Chancelle Mbemba',
    'landing.testimonialRole': 'Motali ya Misala · Kinshasa, RDC',
    'landing.faqTitle': 'Mituna ya bato mingi',
    'landing.faq1.q': 'Ndenge nini nakoki kozwa misala ya lifuti na USD na AURUM ?',
    'landing.faq1.a':
      'Fungola compte ya mosali, silisa profil mpe KYC na yo, mpe futa abonnement ya USD (na porte-monnaie to carte Pesapal) mpo na kozwa misala ya solo oyo efutami na USD.',
    'landing.faq1.aWalletOnly':
      'Fungola compte ya mosali, silisa profil mpe KYC na yo, mpe futa abonnement ya USD na porte-monnaie na yo mpo na kozwa misala ya USD (kofuta na carte Pesapal ekangami mwa moke sikoyo).',
    'landing.faq2.q': 'Ba nzela nini ya mbongo ezali kosala solo na RDC ?',
    'landing.faq2.a':
      'Carte Visa/Mastercard na USD (Pesapal) mpe molongo ya trésorerie ya Kinshasa na USD ezali kosala. Vodacom M-Pesa RDC, Orange Money RDC, Airtel Money RDC mpe Pesapal CDF ezali naino kozela ndingisa ya passerelle.',
    'landing.faq2.aWalletOnly':
      'Molongo ya trésorerie ya Kinshasa na USD mpe kofuta abonnement na porte-monnaie ezali kosala. Kofuta na carte Pesapal ekangami mwa moke sikoyo, mpe Mobile Money RDC ezali kozela ndingisa ya passerelle.',
    'landing.faq3.q': 'Ndenge nini bozali kosalela USD mpe kobatela ba comptes ya kala CDF / RWF ?',
    'landing.faq3.a': 'Misala nyonso ya sika ezali kaka na USD ($). Ba comptes ya kala ya CDF mpe RWF etikalaka kaka mpo na botali kozanga kobongola yango.',
    'landing.faq4.q': 'Mpo na nini misala ya solo esengaka mbongo liboso ?',
    'landing.faq4.a':
      'Mpo na koboya pyramide, mosala nyonso ya solo esengeli ezala na mbongo ya kompani to client liboso ebima.',
    'landing.bottomCtaTitle': 'Banda kosala na AURUM Kinshasa',
  },

  en: {
    'landing.eyebrow': 'Kinshasa · Democratic Republic of the Congo',
    'landing.heroTitle': 'Structured digital work and verified settlements for DRC professionals.',
    'landing.heroSubtitle':
      'AURUM connects organizations operating in Kinshasa and across the DRC with vetted members for field audits, data verification, and QA tasks priced exclusively in US Dollars (USD).',
    'landing.ctaStart': 'Create Member Account',
    'landing.ctaExplore': 'Explore All 10 Categories',
    'landing.ctaClient': 'Fund Tasks as a Client',
    'landing.stat1Value': '10',
    'landing.stat1Label': 'Operational task categories',
    'landing.stat2Value': 'USD ($)',
    'landing.stat2Label': 'Sole operational currency',
    'landing.stat3Value': 'Kinshasa',
    'landing.stat3Label': 'Launch city · +243 market',
    'landing.stat4Value': 'Friday',
    'landing.stat4Label': 'Weekly audited payout batch',
    'landing.heroBadgeCity': 'Kinshasa Launch · Gombe',
    'landing.heroBadgeDesc':
      'Currency-enforced USD ($) ledger, verified task budgets, and audited Friday payouts.',
    'landing.workflowTitle': 'An audited lifecycle from brief to payout',
    'landing.workflowSubtitle':
      'Every live task requires verified company or prepaid client budget allocation before publishing, followed by manual QA sign-off before ledger posting.',
    'landing.step1Title': '1. Select a task',
    'landing.step1Desc':
      'Filter by Kinshasa commune, work mode (field, remote, or hybrid), and difficulty tier.',
    'landing.step2Title': '2. Submit structured evidence',
    'landing.step2Desc': 'Provide requested deliverables, verification links, and field observations.',
    'landing.step3Title': '3. Independent QA review',
    'landing.step3Desc':
      'Reviewers verify quality standards, request revisions if needed, or approve reward posting.',
    'landing.step4Title': '4. Audited Friday settlement',
    'landing.step4Desc':
      'Approved real earnings enter the immutable ledger and Friday treasury disbursement queue.',
    'landing.categoriesTitle': '10 task categories built for the Kinshasa launch',
    'landing.categoriesSubtitle':
      'Browse all 10 live USD-backed task categories and see how deliverables move through independent QA before settlement.',
    'landing.previewTasksCount': '{{count}} tasks',
    'landing.showcaseFieldTag': 'KINSHASA FIELD',
    'landing.showcaseFieldTitle': 'Gombe, Limete & Ngaliema',
    'landing.showcaseFieldDesc':
      'Retail price audits, merchant visibility verification, and neighborhood surveys with structured evidence.',
    'landing.showcaseFieldRange': '$5.00 – $25.00 USD / task',
    'landing.showcaseDigitalTag': 'DIGITAL & LINGALA / FR',
    'landing.showcaseDigitalTitle': 'Mobile, Web QA & Translation',
    'landing.showcaseDigitalDesc':
      'Android app QA, USD commercial receipt classification, and French / Lingala UX translation checks.',
    'landing.showcaseDigitalRange': '$4.00 – $20.00 USD / task',
    'landing.pricingTitle': 'Membership access & honest DRC payment rails',
    'landing.pricingSubtitle':
      'Clear USD pricing tiers alongside the verified operational status of each DRC payment rail.',
    'landing.planPopular': 'Popular',
    'landing.planPeriodDays': '/ {{days}}d',
    'landing.planActivateCta': 'Activate via USD Card (Pesapal)',
    'landing.planActivateWalletCta': 'Activate via USD Wallet',
    'landing.paymentTruthTitle': 'DRC Payment Channel Operational Matrix',
    'landing.paymentTruthSubtitle':
      'Accurate operational status: all active operations enforce USD ($), while DRC Mobile Money rails and live Pesapal USD settlement remain honestly flagged until verified.',
    'landing.paymentOperational': 'Operational',
    'landing.paymentTemporarilyUnavailable': 'Temporarily Unavailable',
    'landing.paymentPendingLiveUsd': 'Pending Live USD Verification',
    'landing.paymentPending': 'Pending Gateway Approval',
    'landing.paymentManualTreasury': 'Manual USD Treasury Queue',
    'landing.channel.PESAPAL_USD_CARD.label': 'Pesapal v3 — Visa / Mastercard (USD)',
    'landing.channel.PESAPAL_USD_CARD.notes':
      'Configured for Pesapal v3 USD checkout; live production USD transaction and settlement verification still required.',
    'landing.channel.PESAPAL_USD_CARD.notesUnavailable':
      'Temporarily unavailable: Pesapal card payments are paused for now. Historical payment records remain preserved.',
    'landing.channel.MPESA_DRC_USD.label': 'Vodacom M-Pesa DRC (USD)',
    'landing.channel.MPESA_DRC_USD.notes':
      'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification required.',
    'landing.channel.ORANGE_MONEY_DRC_USD.label': 'Orange Money DRC (USD)',
    'landing.channel.ORANGE_MONEY_DRC_USD.notes':
      'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification required.',
    'landing.channel.AIRTEL_MONEY_DRC_USD.label': 'Airtel Money DRC (USD)',
    'landing.channel.AIRTEL_MONEY_DRC_USD.notes':
      'UNVERIFIED / NOT ACTIVATED: Direct Mobile Money aggregator approval and live USD settlement verification required.',
    'landing.channel.MANUAL_TREASURY_USD.label': 'Manual Audited USD Settlement (Treasury Queue)',
    'landing.channel.MANUAL_TREASURY_USD.notes':
      'Dual-control manual USD withdrawal settlement queue with mandatory external payment evidence reference.',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.label': 'Historical CDF & RWF Audit Ledger Records',
    'landing.channel.LEGACY_HISTORICAL_CDF_RWF.notes':
      'Read-only historical accounting archive preserved without implicit conversion or commingling with operational USD ledgers.',
    'landing.testimonialQuote':
      '“Structured verification across Gombe, Limete, and Ngaliema lets us track retail audits with clear timestamps and strictly isolated project budgets.”',
    'landing.testimonialAuthor': 'Chancelle Mbemba',
    'landing.testimonialRole': 'Operations Analyst · Kinshasa, DRC',
    'landing.faqTitle': 'Frequently Asked Questions',
    'landing.faq1.q': 'How do members qualify to claim USD-funded tasks on AURUM?',
    'landing.faq1.a':
      'Create a member account, complete your profile and KYC verification, and activate a USD membership tier (via spendable wallet balance or Pesapal card checkout) to claim live funded tasks backed by client escrow or AURUM reserves.',
    'landing.faq1.aWalletOnly':
      'Create a member account, complete your profile and KYC verification, and activate a USD membership tier using your spendable wallet balance to claim live funded tasks (Pesapal card checkout is temporarily unavailable).',
    'landing.faq2.q': 'Which DRC payment channels are operational today vs pending gateway approval?',
    'landing.faq2.a':
      'Pesapal v3 USD cards and the audited Kinshasa USD manual treasury settlement queue are operational. Vodacom M-Pesa DRC, Orange Money DRC, Airtel Money DRC, and Pesapal CDF remain honestly labeled Pending Gateway Approval / disabled for USD-only operations.',
    'landing.faq2.aWalletOnly':
      'The audited Kinshasa USD manual treasury settlement queue and Wallet Balance membership checkout are operational. Pesapal card checkout is temporarily unavailable, and DRC Mobile Money rails remain pending gateway approval.',
    'landing.faq3.q': 'How are USD operations kept separate from historical CDF / RWF records?',
    'landing.faq3.a':
      'All new financial operations—memberships, deposits, task budgets, referrals, and withdrawals—enforce USD only. Historical CDF and RWF records remain preserved read-only for audit without silent conversion or commingling.',
    'landing.faq4.q': 'Why do live tasks require verified funding before publishing?',
    'landing.faq4.a':
      'Under AURUM anti-pyramid safeguards, no live task may publish without an authorized company reserve or verified prepaid client deposit. Membership fees never fund task payouts.',
    'landing.bottomCtaTitle': 'Launch Your Work on AURUM Kinshasa',
  },
};
