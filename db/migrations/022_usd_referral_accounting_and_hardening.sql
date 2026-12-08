-- ============================================================================
-- AURUM Migration 022: Currency-Safe USD Referral Accounting & Demo Hardening
-- Target: MariaDB 11.4+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- Safety Rules:
--   1. Strictly additive & idempotent.
--   2. Adds nullable currency, bonus_amount_usd_cents,
--      min_qualifying_task_reward_usd_cents, currency_review_status, and
--      currency_review_notes BEFORE classification so pre-existing records are
--      never silently defaulted to 'USD' or 'RWF'.
--   3. Classifies historical records strictly in order:
--        (a) authoritative referral_rewards.currency
--        (b) associated referral_campaigns actual currency
--        (c) verified historical source (task, deposit, reward_approval,
--            marketing transaction, or fallback purchase commission)
--        (d) explicit UNKNOWN / REQUIRES_REVIEW (or REQUIRES_REVIEW with
--            CONFLICT_REQUIRES_REVIEW when sources disagree)
--   4. Never overwrites a known CDF or RWF currency and never transfers or
--      zeroes historical RWF, CDF, unknown, or ambiguous/conflicting amounts.
--   5. Migrates USD-cent values only when proven USD and integer cents.
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Add nullable currency, integer USD cents, and review-tracking columns to referral_campaigns
ALTER TABLE referral_campaigns
  ADD COLUMN IF NOT EXISTS currency VARCHAR(32) NULL DEFAULT NULL AFTER is_active,
  ADD COLUMN IF NOT EXISTS bonus_amount_usd_cents BIGINT NULL AFTER currency,
  ADD COLUMN IF NOT EXISTS min_qualifying_task_reward_usd_cents BIGINT NULL AFTER bonus_amount_usd_cents,
  ADD COLUMN IF NOT EXISTS currency_review_status VARCHAR(32) NULL DEFAULT NULL AFTER min_qualifying_task_reward_usd_cents,
  ADD COLUMN IF NOT EXISTS currency_review_notes TEXT NULL AFTER currency_review_status;

-- 2. Preserve legacy baseline RWF campaign (ref_camp_default / AURUM_ONE_LEVEL) unchanged in RWF
UPDATE referral_campaigns
SET currency = 'RWF',
    currency_review_status = COALESCE(currency_review_status, 'VERIFIED'),
    currency_review_notes = COALESCE(currency_review_notes, 'Legacy RWF baseline campaign preserved read-only')
WHERE (id = 'ref_camp_default' OR code = 'AURUM_ONE_LEVEL')
  AND bonus_amount_usd_cents IS NULL
  AND (currency IS NULL OR TRIM(currency) = '');

-- 3. Ensure canonical USD campaign exists and migrate only proven integer-cent values on ref_camp_usd_default
INSERT IGNORE INTO referral_campaigns (
  id, code, name, name_fr, name_en, description, description_fr, description_en,
  is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents,
  currency_review_status, currency_review_notes,
  bonus_amount_rwf, min_qualifying_task_reward_rwf,
  min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer,
  require_verified_referrer, require_referred_verified
) VALUES (
  'ref_camp_usd_default',
  'AURUM_ONE_LEVEL_USD',
  'AURUM One-Level Referral Programme (USD)',
  'Programme de parrainage AURUM (1 niveau — USD)',
  'AURUM One-Level Referral Programme (USD)',
  'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
  'Bonus marketing promotionnel fixe (2,00 $ USD) attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.',
  'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
  1,
  'USD',
  200,
  100,
  'VERIFIED',
  'Canonical USD referral campaign (200 USD cents bonus / 100 USD cents qualifying floor)',
  0,
  0,
  1,
  NULL,
  25,
  1,
  0
);

UPDATE referral_campaigns
SET currency = 'USD',
    currency_review_status = 'REQUIRES_REVIEW',
    currency_review_notes = 'Legacy ref_camp_usd_default bonus_amount_rwf (< 100) could represent whole dollars rather than integer cents, left untouched'
WHERE (id = 'ref_camp_usd_default' OR code = 'AURUM_ONE_LEVEL_USD')
  AND bonus_amount_usd_cents IS NULL
  AND bonus_amount_rwf > 0
  AND bonus_amount_rwf < 100;

UPDATE referral_campaigns
SET currency = 'USD',
    bonus_amount_usd_cents = COALESCE(bonus_amount_usd_cents, NULLIF(bonus_amount_rwf, 0), 200),
    min_qualifying_task_reward_usd_cents = COALESCE(min_qualifying_task_reward_usd_cents, NULLIF(min_qualifying_task_reward_rwf, 0), 100),
    bonus_amount_rwf = 0,
    min_qualifying_task_reward_rwf = 0,
    currency_review_status = COALESCE(currency_review_status, 'VERIFIED'),
    currency_review_notes = COALESCE(currency_review_notes, 'Migrated V21 integer USD cents onto explicit USD columns')
WHERE (id = 'ref_camp_usd_default' OR code = 'AURUM_ONE_LEVEL_USD')
  AND COALESCE(currency_review_status, 'VERIFIED') != 'REQUIRES_REVIEW'
  AND (bonus_amount_rwf = 0 OR bonus_amount_rwf >= 100)
  AND (min_qualifying_task_reward_rwf = 0 OR min_qualifying_task_reward_rwf >= 50)
  AND (
    bonus_amount_usd_cents IS NULL
    OR bonus_amount_rwf != 0
    OR min_qualifying_task_reward_rwf != 0
    OR COALESCE(currency, '') != 'USD'
  );

-- 4. Classify any custom pre-existing referral_campaigns from linked rewards or verified qualifying sources (never defaulting unknown to RWF/USD)
UPDATE referral_campaigns rc
LEFT JOIN (
  SELECT
    campaign_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS rw_curr_cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS rw_curr_val
  FROM referral_rewards
  WHERE UPPER(TRIM(COALESCE(currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
  GROUP BY campaign_id
) rc_rw ON rc_rw.campaign_id = rc.id
LEFT JOIN (
  SELECT
    r2.campaign_id,
    COUNT(DISTINCT src_c) AS src_curr_cnt,
    MIN(src_c) AS src_curr_val
  FROM referrals r2
  LEFT JOIN tasks t2 ON t2.id = r2.qualifying_task_id
  LEFT JOIN client_deposits cd2 ON cd2.id = r2.qualifying_deposit_id
  LEFT JOIN reward_approvals ra2 ON ra2.id = r2.qualifying_reward_approval_id
  JOIN (
    SELECT 'RWF' AS src_c UNION ALL SELECT 'CDF' UNION ALL SELECT 'USD'
  ) allowed_curr ON allowed_curr.src_c IN (
    UPPER(TRIM(COALESCE(t2.currency, ''))),
    UPPER(TRIM(COALESCE(cd2.currency, ''))),
    UPPER(TRIM(COALESCE(ra2.currency, '')))
  )
  GROUP BY r2.campaign_id
) rc_src ON rc_src.campaign_id = rc.id
SET rc.currency = CASE
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) > 1
        OR COALESCE(rc_src.src_curr_cnt, 0) > 1
        OR (COALESCE(rc_rw.rw_curr_cnt, 0) = 1 AND COALESCE(rc_src.src_curr_cnt, 0) = 1 AND rc_rw.rw_curr_val != rc_src.src_curr_val)
      THEN 'REQUIRES_REVIEW'
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) = 1
      THEN rc_rw.rw_curr_val
      WHEN COALESCE(rc_src.src_curr_cnt, 0) = 1
      THEN rc_src.src_curr_val
      ELSE 'UNKNOWN'
    END,
    rc.currency_review_status = CASE
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) > 1
        OR COALESCE(rc_src.src_curr_cnt, 0) > 1
        OR (COALESCE(rc_rw.rw_curr_cnt, 0) = 1 AND COALESCE(rc_src.src_curr_cnt, 0) = 1 AND rc_rw.rw_curr_val != rc_src.src_curr_val)
      THEN 'CONFLICT_REQUIRES_REVIEW'
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) = 1 OR COALESCE(rc_src.src_curr_cnt, 0) = 1
      THEN 'VERIFIED'
      ELSE 'REQUIRES_REVIEW'
    END,
    rc.currency_review_notes = CASE
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) > 1
        OR COALESCE(rc_src.src_curr_cnt, 0) > 1
        OR (COALESCE(rc_rw.rw_curr_cnt, 0) = 1 AND COALESCE(rc_src.src_curr_cnt, 0) = 1 AND rc_rw.rw_curr_val != rc_src.src_curr_val)
      THEN 'Conflicting historical currencies detected across campaign rewards or qualifying sources, left untouched for review'
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) = 1
      THEN 'Classified from unanimous historical referral_rewards currency'
      WHEN COALESCE(rc_src.src_curr_cnt, 0) = 1
      THEN 'Classified from unanimous verified qualifying task, deposit, or reward approval currency'
      ELSE 'Campaign currency could not be established from historical rewards or verified sources, preserved untouched'
    END
WHERE rc.currency IS NULL OR TRIM(rc.currency) = '';

-- 5. Flag any non-default USD campaign with legacy bonus_amount_rwf > 0 so unverified units are never auto-transferred
UPDATE referral_campaigns
SET currency_review_status = 'REQUIRES_REVIEW',
    currency_review_notes = COALESCE(currency_review_notes, 'Custom USD campaign carries legacy bonus_amount_rwf without verified USD-cent mapping, left untouched')
WHERE id != 'ref_camp_usd_default'
  AND code != 'AURUM_ONE_LEVEL_USD'
  AND UPPER(TRIM(COALESCE(currency, ''))) = 'USD'
  AND bonus_amount_usd_cents IS NULL
  AND bonus_amount_rwf > 0;

-- 6. Add nullable currency, integer USD cents, and review-tracking columns to referrals
ALTER TABLE referrals
  ADD COLUMN IF NOT EXISTS currency VARCHAR(32) NULL DEFAULT NULL AFTER qualifying_tasks_completed,
  ADD COLUMN IF NOT EXISTS bonus_amount_usd_cents BIGINT NULL AFTER currency,
  ADD COLUMN IF NOT EXISTS currency_review_status VARCHAR(32) NULL DEFAULT NULL AFTER bonus_amount_usd_cents,
  ADD COLUMN IF NOT EXISTS currency_review_notes TEXT NULL AFTER currency_review_status;

-- 7a. Classify currency review status ONCE using a single shared fail-closed conflict predicate
--     across ALL 7 normalized verified evidence sources:
--       1. referral_rewards.currency
--       2. referral_campaigns.currency
--       3. tasks.currency
--       4. client_deposits.currency
--       5. reward_approvals.currency
--       6. referral_marketing_transactions.currency (including multi-currency check)
--       7. referral_purchase_commissions.commission_currency (including multi-currency check)
--     Empty, NULL, 'UNKNOWN', and 'REQUIRES_REVIEW' values are never treated as verified evidence.
--     If any internal multi-currency aggregate has > 1 currency OR any two verified sources disagree
--     (detected via NULLIF(source, first_verified_source) IS NOT NULL across all 7 sources),
--     the row is unconditionally marked 'CONFLICT_REQUIRES_REVIEW'.
UPDATE referrals r
LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
LEFT JOIN tasks t ON t.id = COALESCE(r.qualifying_task_id, rw.qualifying_task_id)
LEFT JOIN client_deposits cd ON cd.id = COALESCE(r.qualifying_deposit_id, rw.qualifying_deposit_id)
LEFT JOIN reward_approvals ra ON ra.id = r.qualifying_reward_approval_id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS curr
  FROM referral_marketing_transactions
  WHERE referral_id IS NOT NULL
    AND UPPER(TRIM(COALESCE(currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
  GROUP BY referral_id
) rmt_agg ON rmt_agg.referral_id = r.id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(commission_currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(commission_currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(commission_currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(commission_currency))
    END) AS curr
  FROM referral_purchase_commissions
  WHERE referral_id IS NOT NULL
    AND UPPER(TRIM(COALESCE(commission_currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
  GROUP BY referral_id
) rpc_agg ON rpc_agg.referral_id = r.id
SET r.currency_review_status = CASE
      WHEN COALESCE(rmt_agg.cnt, 0) > 1
        OR COALESCE(rpc_agg.cnt, 0) > 1
        OR NULLIF(
             CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
        OR NULLIF(
             CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END,
             COALESCE(
               CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
               CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
               CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
               CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
             )
           ) IS NOT NULL
      THEN 'CONFLICT_REQUIRES_REVIEW'
      WHEN COALESCE(
             CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
             CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
             CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
             CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
             CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
             CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
             CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END
           ) IS NOT NULL
      THEN 'VERIFIED'
      ELSE 'REQUIRES_REVIEW'
    END
WHERE r.currency IS NULL OR TRIM(r.currency) = '';

-- 7b. Derive r.currency and explanatory r.currency_review_notes directly from the committed
--     r.currency_review_status so all three columns are guaranteed to agree and a conflict can
--     never be marked VERIFIED or defaulted to USD/RWF.
UPDATE referrals r
LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
LEFT JOIN tasks t ON t.id = COALESCE(r.qualifying_task_id, rw.qualifying_task_id)
LEFT JOIN client_deposits cd ON cd.id = COALESCE(r.qualifying_deposit_id, rw.qualifying_deposit_id)
LEFT JOIN reward_approvals ra ON ra.id = r.qualifying_reward_approval_id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS curr
  FROM referral_marketing_transactions
  WHERE referral_id IS NOT NULL
    AND UPPER(TRIM(COALESCE(currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
  GROUP BY referral_id
) rmt_agg ON rmt_agg.referral_id = r.id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(commission_currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(commission_currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(commission_currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(commission_currency))
    END) AS curr
  FROM referral_purchase_commissions
  WHERE referral_id IS NOT NULL
    AND UPPER(TRIM(COALESCE(commission_currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
  GROUP BY referral_id
) rpc_agg ON rpc_agg.referral_id = r.id
SET r.currency = CASE
      WHEN r.currency_review_status = 'CONFLICT_REQUIRES_REVIEW'
      THEN 'REQUIRES_REVIEW'
      WHEN r.currency_review_status = 'VERIFIED'
      THEN COALESCE(
        CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END,
        CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END,
        CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
        CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
        CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
        CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END,
        CASE WHEN COALESCE(rpc_agg.cnt, 0) = 1 THEN rpc_agg.curr ELSE NULL END,
        'UNKNOWN'
      )
      ELSE 'UNKNOWN'
    END,
    r.currency_review_notes = CASE
      WHEN r.currency_review_status = 'CONFLICT_REQUIRES_REVIEW' THEN
        CASE
          WHEN COALESCE(rpc_agg.cnt, 0) > 1
          THEN 'Conflicting multiple currencies in referral_purchase_commissions, record preserved untouched for manual review'
          WHEN COALESCE(rmt_agg.cnt, 0) > 1
          THEN 'Conflicting multiple currencies in referral_marketing_transactions, record preserved untouched for manual review'
          WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
            AND UPPER(TRIM(COALESCE(rc.currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
            AND UPPER(TRIM(rw.currency)) != UPPER(TRIM(rc.currency))
          THEN 'Conflicting campaign and referral_rewards currency, record preserved untouched for manual review'
          WHEN COALESCE(rpc_agg.cnt, 0) = 1
            AND (
              NULLIF(CASE WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rw.currency)) END, rpc_agg.curr) IS NOT NULL
              OR NULLIF(CASE WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(rc.currency)) END, rpc_agg.curr) IS NOT NULL
              OR NULLIF(CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END, rpc_agg.curr) IS NOT NULL
              OR NULLIF(CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END, rpc_agg.curr) IS NOT NULL
              OR NULLIF(CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END, rpc_agg.curr) IS NOT NULL
              OR NULLIF(CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END, rpc_agg.curr) IS NOT NULL
            )
          THEN 'Conflicting referral_purchase_commissions currency against other verified referral sources, record preserved untouched for manual review'
          ELSE 'Conflicting verified historical record source currencies, preserved untouched for manual review'
        END
      WHEN r.currency_review_status = 'VERIFIED' THEN
        CASE
          WHEN UPPER(TRIM(COALESCE(rw.currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
          THEN 'Classified from authoritative referral_rewards.currency'
          WHEN UPPER(TRIM(COALESCE(rc.currency, ''))) NOT IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')
          THEN 'Classified from associated referral_campaigns currency'
          WHEN COALESCE(
            CASE WHEN UPPER(TRIM(COALESCE(t.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(t.currency)) END,
            CASE WHEN UPPER(TRIM(COALESCE(cd.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(cd.currency)) END,
            CASE WHEN UPPER(TRIM(COALESCE(ra.currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL ELSE UPPER(TRIM(ra.currency)) END,
            CASE WHEN COALESCE(rmt_agg.cnt, 0) = 1 THEN rmt_agg.curr ELSE NULL END
          ) IS NOT NULL
          THEN 'Classified from verified historical source record'
          WHEN COALESCE(rpc_agg.cnt, 0) = 1
          THEN 'Classified from unanimous referral_purchase_commissions currency'
          ELSE 'Historical currency could not be established from referral_rewards, referral_campaigns, or verified sources, preserved untouched without defaulting'
        END
      ELSE 'Historical currency could not be established from referral_rewards, referral_campaigns, or verified sources, preserved untouched without defaulting'
    END
WHERE r.currency IS NULL OR TRIM(r.currency) = '';

-- 8. Flag ambiguous USD unit or amount mismatches before integer USD-cents migration so values remain untouched
UPDATE referrals r
LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS curr,
    MAX(amount) AS max_amount,
    MIN(amount) AS min_amount
  FROM referral_marketing_transactions
  WHERE referral_id IS NOT NULL
  GROUP BY referral_id
) rmt_agg ON rmt_agg.referral_id = r.id
SET r.currency_review_status = 'REQUIRES_REVIEW',
    r.currency_review_notes = 'USD referral bonus_amount_rwf or unit could not be positively verified as integer cents, left untouched without zeroing'
WHERE UPPER(TRIM(COALESCE(r.currency, ''))) = 'USD'
  AND COALESCE(r.currency_review_status, 'VERIFIED') = 'VERIFIED'
  AND (
    (r.bonus_amount_usd_cents IS NOT NULL AND r.bonus_amount_rwf != 0 AND r.bonus_amount_rwf != r.bonus_amount_usd_cents)
    OR (
      r.bonus_amount_usd_cents IS NULL
      AND rw.id IS NOT NULL
      AND UPPER(TRIM(COALESCE(rw.currency, ''))) != 'USD'
    )
    OR (
      r.bonus_amount_usd_cents IS NULL
      AND rw.id IS NOT NULL
      AND UPPER(TRIM(COALESCE(rw.currency, ''))) = 'USD'
      AND (
        rw.amount < 0
        OR (r.bonus_amount_rwf != 0 AND r.bonus_amount_rwf != rw.amount)
        OR (
          rw.amount > 0
          AND rw.amount < 100
          AND (rc.bonus_amount_usd_cents IS NULL OR rw.amount != rc.bonus_amount_usd_cents)
        )
      )
    )
    OR (
      r.bonus_amount_usd_cents IS NULL
      AND rw.id IS NULL
      AND r.bonus_amount_rwf != 0
      AND NOT (
        COALESCE(rmt_agg.cnt, 0) = 1
        AND rmt_agg.curr = 'USD'
        AND rmt_agg.min_amount = rmt_agg.max_amount
        AND rmt_agg.max_amount = r.bonus_amount_rwf
        AND r.bonus_amount_rwf >= 100
      )
    )
  );

-- 9. Migrate ONLY verified USD integer-cent referrals onto bonus_amount_usd_cents & zero legacy bonus_amount_rwf
--    Historical RWF, CDF, UNKNOWN, REQUIRES_REVIEW, and flagged USD rows are never touched.
UPDATE referrals r
LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
LEFT JOIN (
  SELECT
    referral_id,
    COUNT(DISTINCT CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS cnt,
    MIN(CASE
      WHEN UPPER(TRIM(COALESCE(currency, ''))) IN ('', 'UNKNOWN', 'REQUIRES_REVIEW') THEN NULL
      ELSE UPPER(TRIM(currency))
    END) AS curr,
    MAX(amount) AS max_amount,
    MIN(amount) AS min_amount
  FROM referral_marketing_transactions
  WHERE referral_id IS NOT NULL
  GROUP BY referral_id
) rmt_agg ON rmt_agg.referral_id = r.id
SET r.bonus_amount_usd_cents = CASE
      WHEN r.bonus_amount_usd_cents IS NOT NULL THEN r.bonus_amount_usd_cents
      WHEN rw.id IS NOT NULL AND UPPER(TRIM(COALESCE(rw.currency, ''))) = 'USD' THEN rw.amount
      WHEN rw.id IS NULL AND r.bonus_amount_rwf = 0 THEN 0
      WHEN rw.id IS NULL
        AND COALESCE(rmt_agg.cnt, 0) = 1
        AND rmt_agg.curr = 'USD'
        AND rmt_agg.min_amount = rmt_agg.max_amount
        AND rmt_agg.max_amount = r.bonus_amount_rwf
        AND r.bonus_amount_rwf >= 100
      THEN r.bonus_amount_rwf
      ELSE r.bonus_amount_usd_cents
    END,
    r.bonus_amount_rwf = 0
WHERE UPPER(TRIM(COALESCE(r.currency, ''))) = 'USD'
  AND COALESCE(r.currency_review_status, '') = 'VERIFIED'
  AND (
    (r.bonus_amount_usd_cents IS NOT NULL AND r.bonus_amount_rwf = r.bonus_amount_usd_cents AND r.bonus_amount_rwf != 0)
    OR (
      r.bonus_amount_usd_cents IS NULL
      AND (
        (
          rw.id IS NOT NULL
          AND UPPER(TRIM(COALESCE(rw.currency, ''))) = 'USD'
          AND (r.bonus_amount_rwf = 0 OR r.bonus_amount_rwf = rw.amount)
          AND (rw.amount = 0 OR rw.amount >= 100 OR (rc.bonus_amount_usd_cents IS NOT NULL AND rw.amount = rc.bonus_amount_usd_cents))
        )
        OR (rw.id IS NULL AND r.bonus_amount_rwf = 0)
        OR (
          rw.id IS NULL
          AND r.bonus_amount_rwf >= 100
          AND COALESCE(rmt_agg.cnt, 0) = 1
          AND rmt_agg.curr = 'USD'
          AND rmt_agg.min_amount = rmt_agg.max_amount
          AND rmt_agg.max_amount = r.bonus_amount_rwf
        )
      )
    )
  );

-- 10. Lock default currency to 'USD' ONLY for future inserts (after every existing row is safely classified)
ALTER TABLE referral_campaigns
  MODIFY COLUMN currency VARCHAR(32) NOT NULL DEFAULT 'USD';

ALTER TABLE referrals
  MODIFY COLUMN currency VARCHAR(32) NOT NULL DEFAULT 'USD';

CREATE INDEX IF NOT EXISTS idx_ref_campaigns_curr_active ON referral_campaigns(currency, is_active);
CREATE INDEX IF NOT EXISTS idx_referrals_curr_status ON referrals(currency, status);

-- 11. Idempotent Demo Deactivation & Guardrail Reinforcement
UPDATE system_settings
SET setting_value = 'false'
WHERE setting_key IN ('DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER')
  AND setting_value != 'false';

UPDATE roles
SET is_active = 0
WHERE id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

UPDATE permissions
SET is_active = 0
WHERE (id = 'perm_demo_sandbox' OR code = 'demo:sandbox_manage' OR permission_code = 'demo:sandbox_manage')
  AND COALESCE(is_active, 1) != 0;

UPDATE user_roles
SET is_active = 0, reason = COALESCE(NULLIF(TRIM(reason), ''), 'Demo sandbox role permanently removed')
WHERE role_id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

UPDATE users
SET status = 'DEACTIVATED'
WHERE COALESCE(is_demo, 0) = 1 AND deleted_at IS NULL AND status != 'DEACTIVATED';

UPDATE login_sessions
SET is_revoked = 1
WHERE is_revoked = 0 AND user_id IN (SELECT id FROM users WHERE COALESCE(is_demo, 0) = 1);

UPDATE tasks
SET status = 'CANCELLED', is_demo_enabled = 0
WHERE COALESCE(is_demo, 0) = 1 AND (status != 'CANCELLED' OR is_demo_enabled != 0);

UPDATE business_directory
SET verification_status = 'ARCHIVED'
WHERE (COALESCE(is_demo, 0) = 1 OR record_type = 'DEMO_BUSINESS')
  AND verification_status != 'ARCHIVED';

-- 12. Register Schema Migration V22
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.24_v22_usd_referral_accounting_and_hardening', 'v22_usd_referral_accounting_and_hardening');
