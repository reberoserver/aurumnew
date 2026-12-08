import { db, hashPassword, generateId, toSqlDateTime } from './db.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { seedBusinessDirectory } from './businessDirectoryService.ts';
import { getFailClosedSecurityFlags } from './runtimeConfig.ts';
import {
  RBAC_SYSTEM_ROLES,
  RBAC_GRANULAR_PERMISSIONS,
  RBAC_DEFAULT_ROLE_PERMISSION_MAP,
  RBAC_DEFAULT_DEPARTMENTS,
} from './rbacCatalog.ts';

export async function seedInitialData() {
  const isProduction = getFailClosedSecurityFlags(process.env).isProductionLike;

  // 1. Canonical System Roles (idempotent, preserves existing customizations & active flags)
  for (const r of RBAC_SYSTEM_ROLES) {
    await db.execute(
      `INSERT OR IGNORE INTO roles (id, role_code, role_name, name, description, is_system_role, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [r.id, r.roleCode, r.name, r.name, r.description, r.isSystemRole ? 1 : 0, r.isActive ? 1 : 0]
    );
    await db.execute(
      `UPDATE roles
       SET role_code = COALESCE(NULLIF(TRIM(role_code), ''), ?),
           role_name = COALESCE(NULLIF(TRIM(role_name), ''), ?),
           is_system_role = 1
       WHERE id = ?`,
      [r.roleCode, r.name, r.id]
    );
  }

  // 1b. Canonical V18 Organizational Departments (idempotent)
  for (const dept of RBAC_DEFAULT_DEPARTMENTS) {
    await db.execute(
      `INSERT OR IGNORE INTO departments (
         id, code, name, name_fr, name_en, name_ln, description, description_fr, description_en, is_system, is_active
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        dept.id,
        dept.code,
        dept.name,
        dept.nameFr,
        dept.nameEn,
        dept.nameLn,
        dept.description,
        dept.descriptionFr,
        dept.descriptionEn,
        dept.isSystem ? 1 : 0,
        dept.isActive ? 1 : 0,
      ]
    );
  }

  // 2. Baseline Legacy + Canonical Granular Permissions (idempotent, never overwrites existing records)
  const legacyPermissions = [
    { id: 'perm_task_create', code: 'task:create', module: 'tasks', description: 'Create and edit business tasks' },
    { id: 'perm_task_publish', code: 'task:publish', module: 'tasks', description: 'Publish and allocate budgets to tasks' },
    { id: 'perm_submission_review', code: 'submission:review', module: 'reviews', description: 'Review evidence and grade submissions' },
    { id: 'perm_payout_batch', code: 'payout:batch', module: 'finance', description: 'Generate weekly Thursday payout batches' },
    { id: 'perm_payout_approve', code: 'payout:approve', module: 'finance', description: 'Authorize Friday payout disbursements' },
    { id: 'perm_wallet_view_all', code: 'wallet:view_all', module: 'finance', description: 'Inspect all member ledgers' },
    { id: 'perm_fraud_investigate', code: 'fraud:investigate', module: 'security', description: 'Investigate flags and resolve disputes' },
    { id: 'perm_system_test', code: 'system:test_run', module: 'security', description: 'Execute isolated system test suite' },
    { id: 'perm_client_funding', code: 'client:funding', module: 'clients', description: 'Initiate client prepaid deposits and inspect own funding ledger' },
    { id: 'perm_admin_clients', code: 'admin:clients', module: 'clients', description: 'Verify external clients, inspect ledgers, and execute audited adjustments' },
    { id: 'perm_client_tasks', code: 'client:tasks', module: 'clients', description: 'Create draft client tasks, allocate prepaid budgets, and submit tasks for admin approval' },
    { id: 'perm_admin_client_tasks', code: 'admin:client_tasks', module: 'clients', description: 'Approve, publish, reject, request corrections on, or suspend external client tasks' },
    { id: 'perm_referrals_view', code: 'referrals:view', module: 'referrals', description: 'View personal referral code, referral link, and one-level referral bonus history' },
    { id: 'perm_admin_referrals', code: 'admin:referrals', module: 'referrals', description: 'Configure referral programme rules, allocate marketing budget, and approve or reject referral bonuses' },
    { id: 'perm_wallet_manage', code: 'wallet:manage', module: 'finance', description: 'Manage member wallets, freeze/unfreeze accounts, and initiate adjustments or reversals' },
    { id: 'perm_wallet_approve', code: 'wallet:approve', module: 'finance', description: 'Approve or reject dual-control wallet adjustments, reversals, and withdrawal requests' },
    { id: 'perm_company_fund_register', code: 'company_fund:register', module: 'finance', description: 'Register company funding allocations and submit supporting evidence for verification' },
    { id: 'perm_company_fund_verify', code: 'company_fund:verify', module: 'finance', description: 'Independently verify supporting evidence for company funding allocations' },
    { id: 'perm_company_fund_approve', code: 'company_fund:approve', module: 'finance', description: 'Authorize activation, suspension, and closure of verified company funding allocations' },
  ];

  for (const p of legacyPermissions) {
    await db.execute(
      `INSERT OR IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [p.id, p.code, p.code, p.description, p.module, p.description]
    );
  }

  for (const gp of RBAC_GRANULAR_PERMISSIONS) {
    await db.execute(
      `INSERT OR IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [gp.id, gp.code, gp.code, gp.name, gp.module, gp.description]
    );
  }

  const permRows = await db.queryAll<{ id: string; code: string; permission_code: string | null }>(
    'SELECT id, code, permission_code FROM permissions'
  );
  const permIdByCode = new Map<string, string>();
  for (const pr of permRows) {
    if (pr.code) permIdByCode.set(pr.code, pr.id);
    if (pr.permission_code) permIdByCode.set(pr.permission_code, pr.id);
  }

  // Assign canonical granular permissions idempotently (seed once per role only when role has no granular V16 bindings yet)
  for (const [roleId, codes] of Object.entries(RBAC_DEFAULT_ROLE_PERMISSION_MAP)) {
    const existingSeeded = await db.queryOne<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM role_permissions WHERE role_id = ? AND granted_by = 'SYSTEM_V16'",
      [roleId]
    );
    if (existingSeeded && Number(existingSeeded.cnt) > 0) {
      // Ensure V18 departmental permissions are seeded once if not yet bound by SYSTEM_V18
      const existingV18 = await db.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM role_permissions WHERE role_id = ? AND granted_by = 'SYSTEM_V18'",
        [roleId]
      );
      if (!existingV18 || Number(existingV18.cnt) === 0) {
        for (const code of codes.filter((c) => c.startsWith('departments.'))) {
          const permId = permIdByCode.get(code);
          if (!permId) continue;
          await db.execute(
            `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
             VALUES (?, ?, ?, 'SYSTEM_V18')`,
            [`rp_${roleId}_${permId}`, roleId, permId]
          );
        }
      }
      // Ensure V20 user creation & role delegation permissions are seeded once per role
      const existingV20 = await db.queryOne<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM role_permissions WHERE role_id = ? AND granted_by = 'SYSTEM_V20'",
        [roleId]
      );
      if (!existingV20 || Number(existingV20.cnt) === 0) {
        for (const code of codes.filter(
          (c) =>
            c.startsWith('users.create_') ||
            c.startsWith('roles.assign_') ||
            (roleId === 'ROLE_ADMIN' && c === 'roles.view')
        )) {
          const permId = permIdByCode.get(code);
          if (!permId) continue;
          await db.execute(
            `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
             VALUES (?, ?, ?, 'SYSTEM_V20')`,
            [`rp_${roleId}_${permId}`, roleId, permId]
          );
        }
      }
      continue;
    }
    for (const code of codes) {
      const permId = permIdByCode.get(code);
      if (!permId) continue;
      await db.execute(
        `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
         VALUES (?, ?, ?, 'SYSTEM_V16')`,
        [`rp_${roleId}_${permId}`, roleId, permId]
      );
    }
  }

  // Keep baseline legacy permissions for existing role tests
  for (const p of legacyPermissions) {
    await db.execute(
      `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
       VALUES (?, 'ROLE_SUPER_ADMIN', ?, 'SYSTEM_V16')`,
      [`rp_ROLE_SUPER_ADMIN_${p.id}`, p.id]
    );
  }

  // 3. Baseline System Settings (insert missing keys only; never overwrite customized operational settings)
  const defaultSettings = [
    { key: 'MINIMUM_PAYOUT_USD_CENTS', value: '1000', type: 'INT', category: 'FINANCE', description: 'Minimum accumulated USD balance (in cents, 1000 = $10.00 USD) required for weekly Friday payout / withdrawal' },
    { key: 'WEEKLY_PAYOUT_DAY', value: 'Friday', type: 'STRING', category: 'FINANCE', description: 'Designated weekly payout settlement day' },
    { key: 'RECONCILIATION_DAY', value: 'Thursday', type: 'STRING', category: 'FINANCE', description: 'Designated weekly earnings freeze and batch reconciliation day' },
    { key: 'WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS', value: '5000', type: 'INT', category: 'FINANCE', description: 'Manual wallet credits/debits strictly above this USD cents threshold (5000 = $50.00 USD) require secondary admin approval' },
    { key: 'WALLET_CREDIT_APPROVAL_MODE', value: 'DUAL', type: 'STRING', category: 'FINANCE', description: 'Approval mode exclusively for queued manual wallet credits (SINGLE or DUAL)' },
    { key: 'WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL', value: 'true', type: 'BOOLEAN', category: 'FINANCE', description: 'Require dual-admin approval for compensating reversal transactions' },
    { key: 'PESAPAL_ENVIRONMENT', value: (process.env.PESAPAL_ENV || (isProduction ? 'PRODUCTION' : 'TEST')).toLowerCase(), type: 'STRING', category: 'PAYMENT', description: 'Pesapal Card Checkout Gateway active mode (test / sandbox / production)' },
    { key: 'PESAPAL_LIVE_USD_VERIFIED', value: process.env.PESAPAL_LIVE_USD_VERIFIED === 'true' ? 'true' : 'false', type: 'BOOLEAN', category: 'PAYMENT', description: 'Explicit flag confirming live USD Pesapal production settlement verification' },
    { key: 'DEFAULT_CURRENCY', value: 'USD', type: 'STRING', category: 'FINANCE', description: 'Sole operational currency across AURUM (US Dollar — USD)' },
    { key: 'ALLOW_SELF_REVIEW', value: 'false', type: 'BOOLEAN', category: 'SECURITY', description: 'Strict prohibition on reviewers grading their own task submissions' },
  ];

  for (const s of defaultSettings) {
    await db.execute(
      `INSERT OR IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description)
       VALUES (?, ?, ?, ?, ?)`,
      [s.key, s.value, s.type, s.category, s.description]
    );
  }

  // 4. Baseline Membership Plans (insert if empty; idempotently backfill bilingual FR/EN fields)
  const bilingualPlans = [
    {
      id: 'plan_starter',
      code: 'STARTER',
      name: 'Starter Plan',
      name_fr: 'Formule Starter',
      name_en: 'Starter Plan',
      description: 'Standard platform membership for individuals seeking supplemental digital task rewards.',
      description_fr: 'Abonnement standard pour les particuliers souhaitant accéder aux missions numériques rémunérées.',
      description_en: 'Standard platform membership for individuals seeking supplemental digital task rewards.',
      price_rwf: 6500,
      price_usd: 500,
      billing_period_days: 30,
      max_concurrent_assignments: 3,
      support_tier: 'STANDARD',
      features_en: [
        'Access to standard task marketplace',
        'Up to 3 concurrent task assignments',
        'Basic research & submission guides',
        'Standard weekly Friday payout eligibility',
        'Email customer support (48h SLA)'
      ],
      features_fr: [
        'Accès à la place de marché de missions standard',
        'Jusqu’à 3 missions actives simultanées',
        'Guides de recherche et de soumission inclus',
        'Éligibilité au paiement hebdomadaire du vendredi',
        'Support client par e-mail (SLA 48h)'
      ],
    },
    {
      id: 'plan_professional',
      code: 'PROFESSIONAL',
      name: 'Professional Plan',
      name_fr: 'Formule Professionnelle',
      name_en: 'Professional Plan',
      description: 'Advanced membership with expanded task capacity, specialized surveys, and priority queue handling.',
      description_fr: 'Abonnement avancé offrant une capacité étendue de missions, des sondages spécialisés et une file QA prioritaire.',
      description_en: 'Advanced membership with expanded task capacity, specialized surveys, and priority queue handling.',
      price_rwf: 13000,
      price_usd: 1000,
      billing_period_days: 30,
      max_concurrent_assignments: 7,
      support_tier: 'PRIORITY',
      features_en: [
        'Access to high-yield field research & QA tasks',
        'Up to 7 concurrent task assignments',
        'Advanced submission tooling & checklists',
        'Priority review turnaround (24h SLA)',
        'Direct in-app priority helpdesk'
      ],
      features_fr: [
        'Accès aux missions terrain et QA à forte valeur',
        'Jusqu’à 7 missions actives simultanées',
        'Outils de soumission avancés et listes de contrôle',
        'Traitement QA prioritaire (SLA 24h)',
        'Assistance prioritaire intégrée dans l’application'
      ],
    },
    {
      id: 'plan_business',
      code: 'BUSINESS',
      name: 'Business Partner Plan',
      name_fr: 'Formule Partenaire Business',
      name_en: 'Business Partner Plan',
      description: 'Full-spectrum platform access for professional field researchers, translators, and team leaders.',
      description_fr: 'Accès complet à la plateforme pour les enquêteurs terrain professionnels, traducteurs et chefs d’équipe.',
      description_en: 'Full-spectrum platform access for professional field researchers, translators, and team leaders.',
      price_rwf: 26000,
      price_usd: 2000,
      billing_period_days: 30,
      max_concurrent_assignments: 15,
      support_tier: 'DEDICATED',
      features_en: [
        'Full marketplace access including enterprise audits',
        'Up to 15 concurrent task assignments',
        'Access to specialized offline verification tasks',
        'Dedicated account manager support',
        'Instant transaction reconciliation records'
      ],
      features_fr: [
        'Accès complet à la place de marché dont les audits entreprise',
        'Jusqu’à 15 missions actives simultanées',
        'Accès aux missions spécialisées de vérification terrain',
        'Accompagnement par un gestionnaire de compte dédié',
        'Relevés de réconciliation instantanés des transactions'
      ],
    },
  ];

  const existingPlans = await db.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM membership_plans');
  if (!existingPlans || Number(existingPlans.count) === 0) {
    for (const plan of bilingualPlans) {
      await db.execute(
        `INSERT OR IGNORE INTO membership_plans (
          id, code, name, name_fr, name_en, description, description_fr, description_en,
          price_rwf, price_usd, billing_period_days, max_concurrent_assignments, support_tier,
          features_json, features_fr_json, features_en_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          plan.id,
          plan.code,
          plan.name,
          plan.name_fr,
          plan.name_en,
          plan.description,
          plan.description_fr,
          plan.description_en,
          plan.price_rwf,
          plan.price_usd,
          plan.billing_period_days,
          plan.max_concurrent_assignments,
          plan.support_tier,
          JSON.stringify(plan.features_en),
          JSON.stringify(plan.features_fr),
          JSON.stringify(plan.features_en),
        ]
      );
    }
  } else {
    for (const plan of bilingualPlans) {
      await db.execute(
        `UPDATE membership_plans
         SET name_fr = COALESCE(NULLIF(TRIM(name_fr), ''), ?),
             name_en = COALESCE(NULLIF(TRIM(name_en), ''), ?),
             description_fr = COALESCE(NULLIF(TRIM(description_fr), ''), ?),
             description_en = COALESCE(NULLIF(TRIM(description_en), ''), ?),
             features_fr_json = COALESCE(NULLIF(TRIM(features_fr_json), ''), ?),
             features_en_json = COALESCE(NULLIF(TRIM(features_en_json), ''), ?)
         WHERE id = ?`,
        [
          plan.name_fr,
          plan.name_en,
          plan.description_fr,
          plan.description_en,
          JSON.stringify(plan.features_fr),
          JSON.stringify(plan.features_en),
          plan.id,
        ]
      );
    }
  }

  // 5. Baseline Task Categories (10 categories localized for Kinshasa / DRC)
  const drcCategories = [
    {
      id: 'cat_market_research',
      code: 'MARKET_RESEARCH',
      name: 'Market Research',
      name_fr: 'Études de marché',
      name_en: 'Market Research',
      description: 'Relevés de prix de détail, audits de rayons et études de points de vente à Kinshasa et en RDC.',
      description_fr: 'Relevés de prix de détail, audits de rayons et études de points de vente à Kinshasa et en RDC.',
      description_en: 'Retail shelf price audits, store stock checks, and point-of-sale studies in Kinshasa and DRC.',
      icon: 'TrendingUp',
    },
    {
      id: 'cat_surveys',
      code: 'CONSUMER_SURVEYS',
      name: 'Consumer Surveys',
      name_fr: 'Sondages consommateurs',
      name_en: 'Consumer Surveys',
      description: 'Sondages d’opinion structurés, baromètres qualité réseau et études de consommation FMCG en RDC.',
      description_fr: 'Sondages d’opinion structurés, baromètres qualité réseau et études de consommation FMCG en RDC.',
      description_en: 'Structured consumer opinion surveys, mobile network quality barometers, and FMCG studies in DRC.',
      icon: 'FileText',
    },
    {
      id: 'cat_data_entry',
      code: 'DATA_ENTRY',
      name: 'Data Entry',
      name_fr: 'Saisie de données',
      name_en: 'Data Entry',
      description: 'Numérisation de bordereaux commerciaux, normalisation d’inventaires et structuration de répertoires.',
      description_fr: 'Numérisation de bordereaux commerciaux, normalisation d’inventaires et structuration de répertoires.',
      description_en: 'Digitization of commercial slips, inventory normalization, and business directory structuring.',
      icon: 'Database',
    },
    {
      id: 'cat_data_classification',
      code: 'DATA_CLASSIFICATION',
      name: 'Data Classification',
      name_fr: 'Classification de données',
      name_en: 'Data Classification',
      description: 'Catégorisation de catalogues e-commerce, annotation d’intentions FR/LN et ventilation comptable.',
      description_fr: 'Catégorisation de catalogues e-commerce, annotation d’intentions FR/LN et ventilation comptable.',
      description_en: 'E-commerce catalog tagging, FR/LN customer intent annotation, and analytical ledger coding.',
      icon: 'Tag',
    },
    {
      id: 'cat_app_testing',
      code: 'APP_TESTING',
      name: 'Application Testing',
      name_fr: 'Tests d’applications',
      name_en: 'Application Testing',
      description: 'Tests QA Android/iOS en conditions réseau 3G/4G de Kinshasa et audits d’ergonomie mobile.',
      description_fr: 'Tests QA Android/iOS en conditions réseau 3G/4G de Kinshasa et audits d’ergonomie mobile.',
      description_en: 'Android/iOS QA testing under Kinshasa 3G/4G conditions and mobile usability audits.',
      icon: 'Smartphone',
    },
    {
      id: 'cat_web_testing',
      code: 'WEBSITE_TESTING',
      name: 'Website Testing',
      name_fr: 'Tests de sites web',
      name_en: 'Website Testing',
      description: 'Contrôle responsive multi-écrans, vérification d’accessibilité et audits de clarté de paiement.',
      description_fr: 'Contrôle responsive multi-écrans, vérification d’accessibilité et audits de clarté de paiement.',
      description_en: 'Multi-screen responsive checks, accessibility verification, and checkout clarity audits.',
      icon: 'Globe',
    },
    {
      id: 'cat_translation',
      code: 'TRANSLATION',
      name: 'Translation',
      name_fr: 'Traduction',
      name_en: 'Translation',
      description: 'Traduction contextuelle haute fidélité Français, Lingala, Anglais et Swahili.',
      description_fr: 'Traduction contextuelle haute fidélité Français, Lingala, Anglais et Swahili.',
      description_en: 'High-accuracy contextual translation across French, Lingala, English, and Swahili.',
      icon: 'Languages',
    },
    {
      id: 'cat_content_qa',
      code: 'CONTENT_QA',
      name: 'Content Quality Assurance',
      name_fr: 'Assurance qualité de contenu',
      name_en: 'Content Quality Assurance',
      description: 'Relecture orthographique française, contrôle bilingue FR/LN et conformité éditoriale.',
      description_fr: 'Relecture orthographique française, contrôle bilingue FR/LN et conformité éditoriale.',
      description_en: 'French proofreading, bilingual FR/LN verification, and editorial compliance checks.',
      icon: 'CheckSquare',
    },
    {
      id: 'cat_field_research',
      code: 'FIELD_RESEARCH',
      name: 'Authorized Field Research',
      name_fr: 'Recherche terrain autorisée',
      name_en: 'Authorized Field Research',
      description: 'Audits de bornes solaires, repérage logistique et comptages terrain autorisés à Kinshasa.',
      description_fr: 'Audits de bornes solaires, repérage logistique et comptages terrain autorisés à Kinshasa.',
      description_en: 'Solar kiosk audits, logistics access checks, and authorized public field counts in Kinshasa.',
      icon: 'MapPin',
    },
    {
      id: 'cat_info_verification',
      code: 'INFO_VERIFICATION',
      name: 'Information Verification',
      name_fr: 'Vérification d’informations',
      name_en: 'Information Verification',
      description: 'Confirmation des horaires d’ouverture, contacts publics et emplacements à Kinshasa.',
      description_fr: 'Confirmation des horaires d’ouverture, contacts publics et emplacements à Kinshasa.',
      description_en: 'Confirmation of opening hours, public contacts, and physical locations in Kinshasa.',
      icon: 'ShieldCheck',
    },
  ];

  const existingCategories = await db.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM task_categories');
  if (!existingCategories || Number(existingCategories.count) === 0) {
    for (const c of drcCategories) {
      await db.execute(
        `INSERT OR IGNORE INTO task_categories (id, code, name, name_fr, name_en, description, description_fr, description_en, icon)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [c.id, c.code, c.name, c.name_fr, c.name_en, c.description, c.description_fr, c.description_en, c.icon]
      );
    }
  } else {
    // Idempotently localize legacy Kigali/Kinyarwanda descriptions & backfill bilingual fields on existing categories
    for (const c of drcCategories) {
      await db.execute(
        `UPDATE task_categories
         SET description = CASE WHEN (description LIKE '%Kigali%' OR description LIKE '%Kinyarwanda%') THEN ? ELSE description END,
             name_fr = COALESCE(NULLIF(TRIM(name_fr), ''), ?),
             name_en = COALESCE(NULLIF(TRIM(name_en), ''), ?),
             description_fr = COALESCE(NULLIF(TRIM(description_fr), ''), ?),
             description_en = COALESCE(NULLIF(TRIM(description_en), ''), ?)
         WHERE id = ?`,
        [c.description, c.name_fr, c.name_en, c.description_fr, c.description_en, c.id]
      );
    }
  }

  // 5b. Baseline Referral Marketing Budget Singleton (USD, starts at 0 until admin allocates) & Default Campaign
  await db.execute(
    `INSERT OR IGNORE INTO referral_marketing_accounts (
      id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance
    ) VALUES (?, ?, 'USD', 0, 0, 0, 0)`,
    ['ref_mkt_usd', 'AURUM Marketing Referral Budget (USD)']
  );

  await db.execute(
    `INSERT OR IGNORE INTO referral_campaigns (
      id, code, name, name_fr, name_en, description, description_fr, description_en,
      is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents,
      min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer, require_verified_referrer, require_referred_verified
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'USD', 200, 100, 1, NULL, 25, 1, 0)`,
    [
      'ref_camp_usd_default',
      'AURUM_ONE_LEVEL_USD',
      'AURUM One-Level Referral Programme (USD)',
      'Programme de parrainage AURUM (1 niveau — USD)',
      'AURUM One-Level Referral Programme (USD)',
      'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
      'Bonus marketing promotionnel fixe (2,00 $ USD) attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.',
      'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
    ]
  );

  // 6. Check existing users/admins — NEVER overwrite, reset, or touch existing accounts
  const existingUsers = await db.queryOne<{ count: number }>('SELECT COUNT(*) as count FROM users');
  const existingAdmins = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) as count FROM user_roles WHERE role_id = 'ROLE_SUPER_ADMIN'"
  );

  if ((existingUsers && Number(existingUsers.count) > 0) || (existingAdmins && Number(existingAdmins.count) > 0)) {
    await seedBusinessDirectory();
    return;
  }

  const envLabel = getFailClosedSecurityFlags(process.env).aurumEnv.toUpperCase();
  console.log(`[AURUM-SEED] Bootstrapping initial empty database (Environment: ${envLabel})...`);

  // 7. Initial Super Administrator Bootstrap (empty database only)
  const adminId = 'usr_admin_01';
  let adminPassword = process.env.ADMIN_INITIAL_PASSWORD;

  if (isProduction && !adminPassword) {
    adminPassword = crypto.randomBytes(24).toString('base64url');
    const dataDir = path.resolve(process.cwd(), 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
    const credsPath = path.join(dataDir, 'initial_admin_setup.json');
    fs.writeFileSync(
      credsPath,
      JSON.stringify(
        {
          email: process.env.ADMIN_INITIAL_EMAIL || 'admin@aurum.cd',
          initialPassword: adminPassword,
          generatedAt: new Date().toISOString(),
          notice: 'Change this administrator password immediately after first login. Keep this file confidential.',
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    console.log(`[AURUM-SECURITY] Generated secure initial production administrator credentials to ${credsPath} (0600 permissions).`);
  } else if (!adminPassword) {
    adminPassword = 'AurumAdmin2026!';
  }

  const adminPasswordHash = await hashPassword(adminPassword);
  const adminEmail = process.env.ADMIN_INITIAL_EMAIL || 'admin@aurum.cd';
  const nowSql = toSqlDateTime();

  await db.execute(
    `INSERT OR IGNORE INTO users (id, email, phone_number, password_hash, status, email_verified_at, phone_verified_at)
     VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)`,
    [adminId, adminEmail, '+243810100100', adminPasswordHash, nowSql, nowSql]
  );

  await db.execute(
    `INSERT OR IGNORE INTO user_profiles (user_id, first_name, last_name, national_id, country_code, city, preferred_currency, momo_number, momo_account_name)
     VALUES (?, ?, ?, ?, 'CD', 'Kinshasa', 'USD', '+243810100100', 'Administrateur AURUM RDC')`,
    [adminId, 'Patrick', 'Kabila', 'CD-KIN-1985-456123']
  );

  await db.execute('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', [adminId, 'ROLE_SUPER_ADMIN']);
  await db.execute('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', [adminId, 'ROLE_FINANCE_ADMIN']);

  // Production & staging/local clean start stop here: zero fictional company funding, sample tasks, or dev/demo accounts.
  await seedBusinessDirectory();
}
