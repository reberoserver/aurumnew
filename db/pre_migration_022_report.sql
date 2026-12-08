-- ============================================================================
-- AURUM Pre-Migration 022 Currency Audit Report (Read-Only, V21-Compatible)
-- Target: MariaDB 11.4+ / MySQL 8.0+
-- Purpose:
--   Inspect historical referral_campaigns and referrals BEFORE executing
--   Migration 022 so DBAs/Finance can review classification counts, conflicts,
--   unknown-currency rows, and records proposed for explicit USD-cent backfill.
-- ============================================================================

SET NAMES utf8mb4;

-- 1. Summary Counts Required Before Migration 022
SELECT
  COUNT(*) AS total_referrals,
  SUM(CASE WHEN c.proposed_classification = 'RWF' THEN 1 ELSE 0 END) AS rwf_referrals,
  SUM(CASE WHEN c.proposed_classification = 'CDF' THEN 1 ELSE 0 END) AS cdf_referrals,
  SUM(CASE WHEN c.proposed_classification = 'USD' THEN 1 ELSE 0 END) AS usd_referrals,
  SUM(CASE WHEN c.proposed_classification = 'UNKNOWN' THEN 1 ELSE 0 END) AS unknown_currency_referrals,
  SUM(CASE WHEN c.has_campaign_reward_conflict = 1 THEN 1 ELSE 0 END) AS conflicting_campaign_reward_referrals,
  SUM(CASE WHEN c.has_any_source_conflict = 1 AND c.has_campaign_reward_conflict = 0 THEN 1 ELSE 0 END) AS other_source_conflict_referrals,
  SUM(CASE WHEN c.proposed_usd_cents_conversion = 1 THEN 1 ELSE 0 END) AS proposed_usd_cents_conversion_referrals
FROM (
  SELECT
    base.*,
    CASE
      WHEN base.rw_curr IS NOT NULL
           AND base.camp_curr IS NOT NULL
           AND base.rw_curr != base.camp_curr
      THEN 1 ELSE 0
    END AS has_campaign_reward_conflict,
    CASE
      WHEN (base.rw_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.rw_curr != base.camp_curr)
        OR base.has_qual_src_conflict = 1
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.rw_curr IS NOT NULL AND base.qual_src_curr != base.rw_curr)
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.qual_src_curr != base.camp_curr)
      THEN 1 ELSE 0
    END AS has_any_source_conflict,
    CASE
      WHEN (base.rw_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.rw_curr != base.camp_curr)
        OR base.has_qual_src_conflict = 1
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.rw_curr IS NOT NULL AND base.qual_src_curr != base.rw_curr)
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.qual_src_curr != base.camp_curr)
      THEN 'REQUIRES_REVIEW'
      ELSE COALESCE(
        base.rw_curr,
        base.camp_curr,
        CASE WHEN base.has_qual_src_conflict = 0 THEN base.qual_src_curr ELSE NULL END,
        base.pc_src_curr,
        'UNKNOWN'
      )
    END AS proposed_classification,
    CASE
      WHEN NOT (
        (base.rw_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.rw_curr != base.camp_curr)
        OR base.has_qual_src_conflict = 1
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.rw_curr IS NOT NULL AND base.qual_src_curr != base.rw_curr)
        OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.qual_src_curr != base.camp_curr)
      )
      AND COALESCE(
        base.rw_curr,
        base.camp_curr,
        CASE WHEN base.has_qual_src_conflict = 0 THEN base.qual_src_curr ELSE NULL END,
        base.pc_src_curr,
        'UNKNOWN'
      ) = 'USD'
      AND (
        (
          base.rw_id IS NOT NULL
          AND base.rw_curr = 'USD'
          AND (base.bonus_amount_rwf = 0 OR base.bonus_amount_rwf = base.rw_amount)
          AND (
            base.rw_amount = 0
            OR base.rw_amount >= 100
          )
        )
        OR (base.rw_id IS NULL AND base.bonus_amount_rwf = 0)
        OR (base.rw_id IS NULL AND base.bonus_amount_rwf >= 100 AND base.usd_mkt_tx_matching_amount = 1)
      )
      THEN 1 ELSE 0
    END AS proposed_usd_cents_conversion
  FROM (
    SELECT
      r.id AS referral_id,
      r.campaign_id,
      r.status,
      r.bonus_amount_rwf,
      rw.id AS rw_id,
      rw.amount AS rw_amount,
      NULLIF(UPPER(TRIM(rw.currency)), '') AS rw_curr,
      CASE
        WHEN rc.id = 'ref_camp_default' OR rc.code = 'AURUM_ONE_LEVEL' THEN 'RWF'
        WHEN rc.id = 'ref_camp_usd_default' OR rc.code = 'AURUM_ONE_LEVEL_USD' THEN 'USD'
        WHEN rc_rw.rw_curr_cnt = 1 THEN rc_rw.rw_curr_val
        WHEN COALESCE(rc_rw.rw_curr_cnt, 0) = 0 AND rc_src.src_curr_cnt = 1 THEN rc_src.src_curr_val
        ELSE NULL
      END AS camp_curr,
      CASE
        WHEN COALESCE(rmt_agg.cnt, 0) > 1
          OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(t.currency)), '') != NULLIF(UPPER(TRIM(cd.currency)), ''))
          OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(t.currency)), '') != NULLIF(UPPER(TRIM(ra.currency)), ''))
          OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(t.currency)), '') != rmt_agg.curr)
          OR (NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(cd.currency)), '') != NULLIF(UPPER(TRIM(ra.currency)), ''))
          OR (NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(cd.currency)), '') != rmt_agg.curr)
          OR (NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(ra.currency)), '') != rmt_agg.curr)
        THEN 1 ELSE 0
      END AS has_qual_src_conflict,
      COALESCE(
        NULLIF(UPPER(TRIM(t.currency)), ''),
        NULLIF(UPPER(TRIM(cd.currency)), ''),
        NULLIF(UPPER(TRIM(ra.currency)), ''),
        CASE WHEN rmt_agg.cnt = 1 THEN rmt_agg.curr ELSE NULL END
      ) AS qual_src_curr,
      CASE WHEN rpc_agg.cnt = 1 THEN rpc_agg.curr ELSE NULL END AS pc_src_curr,
      CASE
        WHEN rmt_agg.cnt = 1 AND rmt_agg.curr = 'USD' AND rmt_agg.max_amount = r.bonus_amount_rwf THEN 1
        ELSE 0
      END AS usd_mkt_tx_matching_amount
    FROM referrals r
    LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
    LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
    LEFT JOIN tasks t ON t.id = COALESCE(r.qualifying_task_id, rw.qualifying_task_id)
    LEFT JOIN client_deposits cd ON cd.id = COALESCE(r.qualifying_deposit_id, rw.qualifying_deposit_id)
    LEFT JOIN reward_approvals ra ON ra.id = r.qualifying_reward_approval_id
    LEFT JOIN (
      SELECT
        referral_id,
        COUNT(DISTINCT NULLIF(UPPER(TRIM(currency)), '')) AS cnt,
        MIN(NULLIF(UPPER(TRIM(currency)), '')) AS curr,
        MAX(amount) AS max_amount
      FROM referral_marketing_transactions
      WHERE referral_id IS NOT NULL
      GROUP BY referral_id
    ) rmt_agg ON rmt_agg.referral_id = r.id
    LEFT JOIN (
      SELECT
        referral_id,
        COUNT(DISTINCT NULLIF(UPPER(TRIM(commission_currency)), '')) AS cnt,
        MIN(NULLIF(UPPER(TRIM(commission_currency)), '')) AS curr
      FROM referral_purchase_commissions
      GROUP BY referral_id
    ) rpc_agg ON rpc_agg.referral_id = r.id
    LEFT JOIN (
      SELECT
        campaign_id,
        COUNT(DISTINCT NULLIF(UPPER(TRIM(currency)), '')) AS rw_curr_cnt,
        MIN(NULLIF(UPPER(TRIM(currency)), '')) AS rw_curr_val
      FROM referral_rewards
      WHERE NULLIF(UPPER(TRIM(currency)), '') IS NOT NULL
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
  ) base
) c;

-- 2. Detailed Row-Level Classification Preview (Flagged, Conflicting, Unknown, and USD-Cent Candidates)
SELECT
  base.referral_id,
  base.campaign_id,
  base.campaign_code,
  base.referral_status,
  base.legacy_bonus_amount_rwf,
  base.rw_id,
  base.rw_amount,
  base.rw_curr AS reward_currency,
  base.camp_curr AS inferred_campaign_currency,
  base.qual_src_curr AS verified_source_currency,
  base.pc_src_curr AS purchase_commission_currency,
  CASE
    WHEN (base.rw_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.rw_curr != base.camp_curr)
      OR base.has_qual_src_conflict = 1
      OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.rw_curr IS NOT NULL AND base.qual_src_curr != base.rw_curr)
      OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.qual_src_curr != base.camp_curr)
    THEN 'REQUIRES_REVIEW'
    ELSE COALESCE(
      base.rw_curr,
      base.camp_curr,
      CASE WHEN base.has_qual_src_conflict = 0 THEN base.qual_src_curr ELSE NULL END,
      base.pc_src_curr,
      'UNKNOWN'
    )
  END AS proposed_currency,
  CASE
    WHEN base.rw_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.rw_curr != base.camp_curr
    THEN 'CONFLICT_CAMPAIGN_VS_REWARD'
    WHEN base.has_qual_src_conflict = 1
      OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.rw_curr IS NOT NULL AND base.qual_src_curr != base.rw_curr)
      OR (base.has_qual_src_conflict = 0 AND base.qual_src_curr IS NOT NULL AND base.camp_curr IS NOT NULL AND base.qual_src_curr != base.camp_curr)
    THEN 'CONFLICT_VERIFIED_SOURCE'
    WHEN COALESCE(
      base.rw_curr,
      base.camp_curr,
      CASE WHEN base.has_qual_src_conflict = 0 THEN base.qual_src_curr ELSE NULL END,
      base.pc_src_curr,
      'UNKNOWN'
    ) = 'UNKNOWN'
    THEN 'UNKNOWN_REQUIRES_REVIEW'
    WHEN COALESCE(
      base.rw_curr,
      base.camp_curr,
      CASE WHEN base.has_qual_src_conflict = 0 THEN base.qual_src_curr ELSE NULL END,
      base.pc_src_curr,
      'UNKNOWN'
    ) = 'USD'
    AND NOT (
      (
        base.rw_id IS NOT NULL
        AND base.rw_curr = 'USD'
        AND (base.legacy_bonus_amount_rwf = 0 OR base.legacy_bonus_amount_rwf = base.rw_amount)
        AND (
          base.rw_amount = 0
          OR base.rw_amount >= 100
        )
      )
      OR (base.rw_id IS NULL AND base.legacy_bonus_amount_rwf = 0)
      OR (base.rw_id IS NULL AND base.legacy_bonus_amount_rwf >= 100 AND base.usd_mkt_tx_matching_amount = 1)
    )
    THEN 'AMBIGUOUS_USD_UNIT_OR_AMOUNT_REQUIRES_REVIEW'
    ELSE 'VERIFIED'
  END AS review_classification
FROM (
  SELECT
    r.id AS referral_id,
    r.campaign_id,
    rc.code AS campaign_code,
    r.status AS referral_status,
    r.bonus_amount_rwf AS legacy_bonus_amount_rwf,
    rw.id AS rw_id,
    rw.amount AS rw_amount,
    NULLIF(UPPER(TRIM(rw.currency)), '') AS rw_curr,
    CASE
      WHEN rc.id = 'ref_camp_default' OR rc.code = 'AURUM_ONE_LEVEL' THEN 'RWF'
      WHEN rc.id = 'ref_camp_usd_default' OR rc.code = 'AURUM_ONE_LEVEL_USD' THEN 'USD'
      WHEN rc_rw.rw_curr_cnt = 1 THEN rc_rw.rw_curr_val
      WHEN COALESCE(rc_rw.rw_curr_cnt, 0) = 0 AND rc_src.src_curr_cnt = 1 THEN rc_src.src_curr_val
      ELSE NULL
    END AS camp_curr,
    CASE
      WHEN COALESCE(rmt_agg.cnt, 0) > 1
        OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(t.currency)), '') != NULLIF(UPPER(TRIM(cd.currency)), ''))
        OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(t.currency)), '') != NULLIF(UPPER(TRIM(ra.currency)), ''))
        OR (NULLIF(UPPER(TRIM(t.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(t.currency)), '') != rmt_agg.curr)
        OR (NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND NULLIF(UPPER(TRIM(cd.currency)), '') != NULLIF(UPPER(TRIM(ra.currency)), ''))
        OR (NULLIF(UPPER(TRIM(cd.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(cd.currency)), '') != rmt_agg.curr)
        OR (NULLIF(UPPER(TRIM(ra.currency)), '') IS NOT NULL AND COALESCE(rmt_agg.cnt, 0) = 1 AND NULLIF(UPPER(TRIM(ra.currency)), '') != rmt_agg.curr)
      THEN 1 ELSE 0
    END AS has_qual_src_conflict,
    COALESCE(
      NULLIF(UPPER(TRIM(t.currency)), ''),
      NULLIF(UPPER(TRIM(cd.currency)), ''),
      NULLIF(UPPER(TRIM(ra.currency)), ''),
      CASE WHEN rmt_agg.cnt = 1 THEN rmt_agg.curr ELSE NULL END
    ) AS qual_src_curr,
    CASE WHEN rpc_agg.cnt = 1 THEN rpc_agg.curr ELSE NULL END AS pc_src_curr,
    CASE
      WHEN rmt_agg.cnt = 1 AND rmt_agg.curr = 'USD' AND rmt_agg.max_amount = r.bonus_amount_rwf THEN 1
      ELSE 0
    END AS usd_mkt_tx_matching_amount
  FROM referrals r
  LEFT JOIN referral_campaigns rc ON rc.id = r.campaign_id
  LEFT JOIN referral_rewards rw ON rw.referral_id = r.id
  LEFT JOIN tasks t ON t.id = COALESCE(r.qualifying_task_id, rw.qualifying_task_id)
  LEFT JOIN client_deposits cd ON cd.id = COALESCE(r.qualifying_deposit_id, rw.qualifying_deposit_id)
  LEFT JOIN reward_approvals ra ON ra.id = r.qualifying_reward_approval_id
  LEFT JOIN (
    SELECT
      referral_id,
      COUNT(DISTINCT NULLIF(UPPER(TRIM(currency)), '')) AS cnt,
      MIN(NULLIF(UPPER(TRIM(currency)), '')) AS curr,
      MAX(amount) AS max_amount
    FROM referral_marketing_transactions
    WHERE referral_id IS NOT NULL
    GROUP BY referral_id
  ) rmt_agg ON rmt_agg.referral_id = r.id
  LEFT JOIN (
    SELECT
      referral_id,
      COUNT(DISTINCT NULLIF(UPPER(TRIM(commission_currency)), '')) AS cnt,
      MIN(NULLIF(UPPER(TRIM(commission_currency)), '')) AS curr
    FROM referral_purchase_commissions
    GROUP BY referral_id
  ) rpc_agg ON rpc_agg.referral_id = r.id
  LEFT JOIN (
    SELECT
      campaign_id,
      COUNT(DISTINCT NULLIF(UPPER(TRIM(currency)), '')) AS rw_curr_cnt,
      MIN(NULLIF(UPPER(TRIM(currency)), '')) AS rw_curr_val
    FROM referral_rewards
    WHERE NULLIF(UPPER(TRIM(currency)), '') IS NOT NULL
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
) base
ORDER BY base.referral_id;
