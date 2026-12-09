export interface UserProfile {
  user_id: string;
  first_name: string;
  last_name: string;
  national_id?: string;
  country_code: string;
  city: string;
  avatar_url?: string;
  preferred_currency: string;
  payout_phone?: string;
  skills?: string[];
  languages?: string[];
  task_interests?: string[];
  experience_level?: string | null;
  experience_summary?: string | null;
  membership_tier_label?: string | null;
  preferred_language?: string;
}

export interface UserSubscription {
  id: string;
  user_id: string;
  plan_id: string;
  plan_name: string;
  plan_code: 'STARTER' | 'PROFESSIONAL' | 'BUSINESS';
  status: 'PENDING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELLED' | 'EXPIRED';
  starts_at: string;
  expires_at: string;
  auto_renew: number;
  max_concurrent_assignments: number;
  support_tier: string;
}

export interface UserKYC {
  id: string;
  user_id: string;
  document_type: string;
  document_number: string;
  status: 'UNSUBMITTED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
  rejection_reason?: string;
}

export interface RbacAssignedRoleSummary {
  id: string;
  roleCode: string;
  roleName: string;
  isSystemRole: boolean;
  isActive: boolean;
  assignedAt: string | null;
  expiresAt: string | null;
}

export interface RbacPermissionOverride {
  id: string;
  permissionId: string;
  permissionCode: string;
  permissionName?: string;
  effect: 'ALLOW' | 'DENY';
  reason: string;
  grantedBy: string;
  expiresAt: string | null;
  isActive: boolean;
  revokedBy?: string | null;
  revokedAt?: string | null;
  createdAt?: string;
}

export interface UserDepartmentSummary {
  id: string;
  code: string;
  name: string;
  nameFr?: string | null;
  nameEn?: string | null;
  nameLn?: string | null;
  supervisorUserId?: string | null;
  supervisorEmail?: string | null;
  isManager?: boolean;
}

export type AccountType = 'MEMBER' | 'STAFF' | 'CLIENT' | 'ADMINISTRATOR';

export interface User {
  id: string;
  email: string;
  phoneNumber?: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | string;
  accountType?: AccountType;
  lastLoginAt?: string | null;
  mustRotatePassword?: boolean;
  passwordRotatedAt?: string | null;
  profile: UserProfile;
  roles: string[];
  permissions?: string[];
  rbacRoles?: RbacAssignedRoleSummary[];
  permissionOverrides?: RbacPermissionOverride[];
  department?: UserDepartmentSummary | null;
  canAccessAdmin?: boolean;
  isSuperAdmin?: boolean;
  subscription?: UserSubscription;
  kyc?: UserKYC;
}

export interface Wallet {
  id: string;
  user_id: string;
  currency: string;
  status?: 'ACTIVE' | 'FROZEN';
  pending_balance: number;
  approved_balance: number;
  available_balance: number;
  promotional_balance?: number;
  reserved_payout_balance: number;
  total_paid_earnings: number;
  freeze_reason?: string | null;
  frozen_by?: string | null;
  frozen_at?: string | null;
  unfrozen_by?: string | null;
  unfrozen_at?: string | null;
  updated_at?: string;
}

export interface WalletTransaction {
  id: string;
  transaction_reference?: string | null;
  wallet_id: string;
  user_id: string;
  transaction_type: string;
  transaction_category?: string | null;
  direction?: 'CREDIT' | 'DEBIT' | 'NEUTRAL';
  amount: number;
  currency: string;
  status?: 'PENDING' | 'COMPLETED' | 'REVERSED' | 'FAILED';
  balance_before: number;
  balance_after: number;
  reference_type: string;
  reference_id: string;
  funding_source_type?: string | null;
  funding_classification?: string | null;
  is_withdrawable?: number;
  actor_id?: string | null;
  actor_email?: string | null;
  description: string;
  reason?: string | null;
  external_reference?: string | null;
  reversed_transaction_id?: string | null;
  reversed_by_tx_id?: string | null;
  reversed_by_reference?: string | null;
  metadata_json?: string | null;
  member_email?: string;
  first_name?: string;
  last_name?: string;
  created_at: string;
}

export interface MembershipPayment {
  id: string;
  subscription_id: string;
  wallet_id?: string | null;
  wallet_transaction_id?: string | null;
  amount: number;
  currency: string;
  payment_method: string;
  provider_reference?: string;
  idempotency_key?: string | null;
  external_transaction_id?: string;
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
  failure_reason?: string;
  paid_at?: string;
  created_at: string;
  plan_name: string;
  plan_code: string;
  billing_period_days: number;
}

export interface MembershipPlan {
  id: string;
  code: string;
  name: string;
  description: string;
  price_rwf: number;
  price_cdf?: number | null;
  price_usd: number;
  billing_period_days: number;
  max_concurrent_assignments: number;
  support_tier: string;
  features: string[];
  translationStatus?: 'AVAILABLE' | 'MISSING_EN' | string;
  translationMissing?: boolean;
  translationSourceLang?: 'fr' | 'en' | string;
  missingTranslationFields?: string[];
}

export interface TaskCategory {
  id: string;
  code: string;
  name: string;
  description: string;
  icon: string;
  total_count?: number;
  available_count?: number;
  active_count?: number;
  field_count?: number;
  remote_count?: number;
  primary_work_mode?: 'FIELD' | 'REMOTE' | 'HYBRID';
  live_count?: number;
  translationStatus?: 'AVAILABLE' | 'MISSING_EN' | string;
  translationMissing?: boolean;
  translationSourceLang?: 'fr' | 'en' | string;
  missingTranslationFields?: string[];
}

export interface Task {
  id: string;
  category_id: string;
  category_name?: string;
  category_code?: string;
  category_icon?: string;
  funding_source_type?: 'COMPANY' | 'CLIENT';
  funding_source_name?: string;
  title: string;
  description: string;
  instructions: string;
  required_qualifications?: string;
  reward_amount: number;
  currency: string;
  max_assignments: number;
  active_assignments_count: number;
  completed_assignments_count: number;
  estimated_minutes: number;
  deadline_hours: number;
  evidence_requirements: string;
  status: string;
  market_country?: string | null;
  location_city?: string | null;
  work_mode?: 'FIELD' | 'REMOTE' | 'HYBRID' | string | null;
  difficulty?: 'EASY' | 'MEDIUM' | 'HARD' | string | null;
  deliverable_summary?: string | null;
  submission_format?: string | null;
  review_criteria?: string | null;
  canAccept?: boolean;
  isAssignedToUser?: boolean;
  userAssignment?: any;
  translationStatus?: 'AVAILABLE' | 'MISSING_EN' | string;
  translationMissing?: boolean;
  translationSourceLang?: 'fr' | 'en' | string;
  missingTranslationFields?: string[];
}

export interface TaskAssignment {
  id: string;
  task_id: string;
  title: string;
  reward_amount: number;
  currency: string;
  category_name: string;
  evidence_requirements: string;
  status: string;
  assigned_at: string;
  deadline_at: string;
  location_city?: string | null;
  work_mode?: string | null;
  difficulty?: string | null;
  deliverable_summary?: string | null;
  submission_format?: string | null;
  review_criteria?: string | null;
  submission_id?: string;
  submission_status?: string;
  submission_text?: string;
  evidence_url?: string;
  review_verdict?: string;
  review_feedback?: string;
  translationStatus?: 'AVAILABLE' | 'MISSING_EN' | string;
  translationMissing?: boolean;
  translationSourceLang?: 'fr' | 'en' | string;
  missingTranslationFields?: string[];
}

export interface TaskSubmission {
  id: string;
  assignment_id: string;
  task_id: string;
  task_title: string;
  reward_amount: number;
  currency: string;
  evidence_requirements: string;
  user_id: string;
  first_name: string;
  last_name: string;
  national_id?: string;
  payout_phone?: string;
  member_email: string;
  submission_text: string;
  evidence_url?: string;
  evidence_file_name?: string;
  status: string;
  submitted_at: string;
  review_feedback?: string | null;
  location_city?: string | null;
  work_mode?: string | null;
  difficulty?: string | null;
}

export interface PayoutBatch {
  id: string;
  batch_reference: string;
  scheduled_payout_date: string;
  payout_day: string;
  currency?: string;
  total_recipients: number;
  total_amount: number;
  status: 'DRAFT' | 'RECONCILED' | 'FINANCE_APPROVED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  created_at: string;
  approved_at?: string;
  executed_at?: string;
  items?: PayoutItem[];
}

export interface PayoutItem {
  id: string;
  batch_id: string;
  user_id: string;
  amount: number;
  currency: string;
  destination_phone: string;
  destination_name: string;
  status: string;
  provider_reference?: string;
  failure_message?: string;
  settled_at?: string;
}

export interface AuditLog {
  id: string;
  actor_id?: string;
  actor_email?: string;
  action: string;
  resource_type: string;
  resource_id?: string;
  ip_address?: string;
  details_json?: string;
  created_at: string;
}

export interface FraudFlag {
  id: string;
  target_user_id: string;
  user_email: string;
  first_name: string;
  last_name: string;
  flag_type: string;
  severity: string;
  status: string;
  evidence_summary: string;
  created_at: string;
}

export interface Dispute {
  id: string;
  submission_id: string;
  task_title: string;
  reward_amount: number;
  user_id: string;
  member_email: string;
  first_name: string;
  last_name: string;
  reason: string;
  status: string;
  created_at: string;
}

export interface ExternalClient {
  id: string;
  user_id: string;
  business_name: string;
  client_type?: 'BUSINESS' | 'INDIVIDUAL';
  contact_person: string;
  email: string;
  phone_number: string;
  country: string;
  business_description: string;
  account_status: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';
  verification_status: 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
  verification_notes?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  registered_at: string;
  created_at: string;
  updated_at: string;
  user_status?: string;
  funding_account_id?: string;
  funding_currency?: string;
  total_verified_deposits?: number;
  available_balance?: number;
  reserved_task_budget?: number;
  spent_task_budget?: number;
  refunded_funds?: number;
  isLedgerBalanced?: boolean;
  ledgerDiscrepancies?: string[];
}

export interface ClientFundingAccount {
  id: string;
  client_id: string;
  currency: string;
  total_verified_deposits: number;
  available_balance: number;
  reserved_task_budget: number;
  spent_task_budget: number;
  refunded_funds: number;
  created_at: string;
  updated_at: string;
}

export interface ClientDeposit {
  id: string;
  client_id: string;
  funding_account_id: string;
  transaction_reference: string;
  amount: number;
  currency: string;
  payment_method: string;
  provider_reference?: string;
  external_transaction_id?: string;
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
  failure_reason?: string;
  verified_at?: string;
  paid_at?: string;
  created_at: string;
  updated_at: string;
  business_name?: string;
  email?: string;
}

export interface ClientFundingTransaction {
  id: string;
  client_id: string;
  funding_account_id: string;
  transaction_reference: string;
  transaction_type:
    | 'CLIENT_DEPOSIT'
    | 'TASK_BUDGET_RESERVATION'
    | 'TASK_BUDGET_RELEASE'
    | 'TASK_BUDGET_REFUND'
    | 'TASK_BUDGET_SPEND'
    | 'ADMIN_ADJUSTMENT';
  amount: number;
  currency: string;
  balance_before: number;
  balance_after: number;
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'REVERSED';
  provider_reference?: string;
  idempotency_key: string;
  actor_id?: string;
  reason?: string;
  metadata_json?: string;
  verified_at?: string;
  created_at: string;
  business_name?: string;
}

export interface ClientFundingReconciliation {
  clientId: string;
  fundingAccountId: string;
  isBalanced: boolean;
  discrepancies: string[];
  stored: {
    total_verified_deposits: number;
    available_balance: number;
    reserved_task_budget: number;
    spent_task_budget: number;
    refunded_funds: number;
  };
  computed: {
    total_verified_deposits: number;
    available_balance: number;
    reserved_task_budget: number;
    spent_task_budget: number;
    refunded_funds: number;
    admin_adjustments_net: number;
  };
  successfulDepositsTotal: number;
}

export interface TaskAttachment {
  id: string;
  name: string;
  url: string;
  mimeType: string;
  sizeBytes?: number;
}

export interface TaskBudgetSummary {
  total_allocated: number;
  reserved_amount: number;
  committed_amount: number;
  disbursed_amount: number;
  released_amount: number;
  refunded_amount: number;
  remaining_budget: number;
}

export interface TaskApprovalEvent {
  id: string;
  task_id: string;
  actor_id?: string | null;
  actor_email?: string | null;
  actor_role?: string | null;
  event_type: string;
  previous_status?: string | null;
  new_status: string;
  notes?: string | null;
  metadata_json?: string | null;
  created_at: string;
}

export interface ClientTask extends Task {
  funding_source_type: 'COMPANY' | 'CLIENT';
  client_id?: string | null;
  funding_account_id?: string | null;
  category_code?: string;
  country_eligibility: string;
  total_budget: number;
  funding_status: 'UNFUNDED' | 'RESERVED' | 'PARTIALLY_SPENT' | 'FULLY_SPENT' | 'RELEASED' | 'REFUNDED';
  approval_status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED' | 'SUSPENDED';
  submission_deadline?: string | null;
  attachments?: TaskAttachment[];
  submitted_for_approval_at?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  rejected_by?: string | null;
  rejected_at?: string | null;
  rejection_reason?: string | null;
  review_notes?: string | null;
  published_at?: string | null;
  cancelled_at?: string | null;
  created_at: string;
  updated_at: string;
  budget_summary: TaskBudgetSummary;
  client_business_name?: string;
  client_contact_person?: string;
  client_email?: string;
  client_phone_number?: string;
  client_country?: string;
  client_account_status?: string;
  client_verification_status?: string;
  client_available_balance?: number;
  client_reserved_task_budget?: number;
  client_spent_task_budget?: number;
}

export interface ClientTasksSummary {
  totalTasks: number;
  draftCount: number;
  fundedCount: number;
  pendingApprovalCount: number;
  approvedPublishedCount: number;
  changesOrRejectedCount: number;
  completedCount: number;
  cancelledCount: number;
  totalCommittedBudgetRwf: number;
  totalDisbursedRwf: number;
  totalRemainingReservedRwf: number;
}

export interface AdminClientTaskStats {
  totalClientTasks: number;
  pendingApprovals: number;
  approved: number;
  rejected: number;
  changesRequested: number;
  activeClientTasks: number;
  suspendedTasks: number;
  totalReservedClientFundingRwf: number;
}

export interface ReferralCampaignSummary {
  id: string;
  name: string;
  nameFr?: string | null;
  nameEn?: string | null;
  description?: string | null;
  descriptionFr?: string | null;
  descriptionEn?: string | null;
  isActive: boolean;
  currency?: string;
  bonusAmountUsdCents: number;
  minQualifyingTaskRewardUsdCents: number;
  minQualifyingTasks: number;
  maxBonusesPerReferrer: number | null;
  startsAt?: string | null;
  endsAt?: string | null;
  translationStatus?: 'AVAILABLE' | 'MISSING_EN' | string;
  translationMissing?: boolean;
  translationSourceLang?: 'fr' | 'en' | string;
  missingTranslationFields?: string[];
}

export type CanonicalReferralStage =
  | 'PENDING_QUALIFICATION'
  | 'PENDING_BUDGET'
  | 'ELIGIBLE'
  | 'APPROVED_FOR_PAYMENT'
  | 'PAID'
  | 'REJECTED'
  | 'FLAGGED_FOR_REVIEW';

export interface ReferralRecord {
  id: string;
  referral_code_used: string;
  referrer_user_id?: string;
  referrer_type?: 'MEMBER' | 'CLIENT';
  referrer_email?: string;
  referrer_first_name?: string;
  referrer_last_name?: string;
  referrer_business_name?: string;
  referrer_client_type?: 'BUSINESS' | 'INDIVIDUAL';
  referred_user_id?: string;
  referred_type: 'MEMBER' | 'CLIENT';
  referred_email?: string;
  referred_email_masked?: string;
  referred_display_name?: string;
  referred_first_name?: string;
  referred_last_name?: string;
  referred_business_name?: string;
  referred_client_type?: 'BUSINESS' | 'INDIVIDUAL';
  status: string;
  workflow_stage?: CanonicalReferralStage;
  qualifying_tasks_completed: number;
  currency?: string;
  bonus_amount_usd_cents?: number | null;
  bonus_amount_rwf?: number | null;
  currency_review_status?: string | null;
  currency_review_notes?: string | null;
  is_legacy_non_usd?: boolean;
  legacy_display_amount?: number | null;
  legacy_display_currency?: string | null;
  payout_eligible_usd?: boolean;
  is_suspicious: number;
  suspicion_reason?: string | null;
  qualified_at?: string | null;
  reviewed_at?: string | null;
  review_notes?: string | null;
  paid_at?: string | null;
  payout_reference?: string | null;
  payment_method?: string | null;
  payment_date?: string | null;
  payment_notes?: string | null;
  reward_id?: string | null;
  reward_status?: string | null;
  reward_amount?: number | null;
  reward_currency?: string | null;
  milestone_summary?: {
    verifiedActive: boolean;
    depositConfirmed: boolean;
    taskCreated: boolean;
    taskSubmitted: boolean;
    taskApproved: boolean;
  } | null;
  ip_address?: string | null;
  created_at: string;
}

export interface ReferralRewardRecord {
  id: string;
  referral_id: string;
  amount: number;
  currency: string;
  status: 'PENDING_BUDGET' | 'PENDING_APPROVAL' | 'APPROVED' | 'PAID' | 'REJECTED';
  workflow_stage?: CanonicalReferralStage;
  referred_type?: 'MEMBER' | 'CLIENT';
  referral_code_used?: string;
  qualifying_submission_id?: string | null;
  qualifying_task_id?: string | null;
  qualifying_deposit_id?: string | null;
  approved_at?: string | null;
  paid_at?: string | null;
  payout_reference?: string | null;
  payment_method?: string | null;
  payment_date?: string | null;
  payment_notes?: string | null;
  rejection_reason?: string | null;
  created_at: string;
}

export interface PurchaseReferralCommissionRecord {
  id: string;
  payment_id: string;
  subscription_id: string;
  referral_id: string;
  referrer_user_id: string;
  referred_user_id: string;
  referred_type?: 'MEMBER' | 'CLIENT';
  referral_code_used?: string;
  referred_email_masked?: string;
  referred_display_name?: string;
  package_id: string;
  package_name: string;
  payment_amount: number;
  payment_currency: string;
  commission_rate_bps: number;
  commission_rate_percent?: number;
  commission_amount: number;
  commission_currency: string;
  status:
    | 'CREDITED'
    | 'REVERSED'
    | 'REVERSAL_PENDING'
    | 'BLOCKED_SUSPICIOUS'
    | 'BLOCKED_INELIGIBLE'
    | 'CANCELLED_PAYMENT_REVERSED'
    | 'SKIPPED'
    | string;
  wallet_id?: string | null;
  wallet_transaction_id?: string | null;
  wallet_transaction_reference?: string | null;
  reversal_wallet_transaction_id?: string | null;
  reversal_wallet_transaction_reference?: string | null;
  provider_reference?: string | null;
  external_transaction_id?: string | null;
  notes?: string | null;
  reversal_reason?: string | null;
  payment_confirmed_at: string;
  credited_at?: string | null;
  reversed_at?: string | null;
  created_at: string;
}

export interface ReferralMeResponse {
  eligible: boolean;
  ineligibleReason: string | null;
  referralCode: string | null;
  referralLink: string | null;
  ownerType: 'MEMBER' | 'CLIENT';
  campaign: ReferralCampaignSummary | null;
  purchaseCommissionPolicy?: {
    ratePercent: number;
    rateBps: number;
    creditTarget: string;
    currency?: string;
    oneLevelOnly: boolean;
  };
  purchaseCommissionStats?: {
    currency?: string;
    walletCurrency?: string;
    totalCommissionsCount: number;
    creditedCount: number;
    reversedCount: number;
    reversalPendingCount: number;
    blockedCount: number;
    totalGrossCreditedUsdCents: number;
    totalReversedUsdCents: number;
    netEarnedUsdCents: number;
    currentWalletAvailableUsdCents: number;
  };
  purchaseCommissions?: PurchaseReferralCommissionRecord[];
  stats: {
    totalReferrals: number;
    referredMembersCount: number;
    referredClientsCount: number;
    pendingReferrals: number;
    qualifiedReferrals: number;
    pendingBudgetRewardsUsdCents: number;
    pendingBudgetRewardsCount: number;
    approvedBonusesUsdCents: number;
    paidBonusesUsdCents: number;
    totalConfirmedBonusesUsdCents: number;
    approvedBonusesCount: number;
    paidBonusesCount: number;
  };
  referrals: ReferralRecord[];
  rewardTransactions: ReferralRewardRecord[];
}

export interface WalletBalanceSummary {
  currency?: string;
  availableBalance: number;
  promotionalBalance: number;
  pendingEarnings: number;
  approvedEarnings: number;
  reservedWithdrawalAmount: number;
  totalEarningsToDate: number;
  totalWithdrawalsToDate: number;
  totalMembershipPayments: number;
  totalReferralCommissions: number;
  totalRefundsAndAdjustments: number;
  totalRefunds: number;
  totalPromotionalCredits: number;
  walletStatus: 'ACTIVE' | 'FROZEN' | string;
  minimumWithdrawalAmount?: number;
  minimumWithdrawalUsdCents?: number;
  minimumWithdrawalRwf?: number;
}

export interface WalletWithdrawalEligibility {
  currency?: string;
  minimumWithdrawalAmount?: number;
  minimumWithdrawalUsdCents?: number;
  minimumWithdrawalRwf?: number;
  isFrozen: boolean;
  payoutPhone: string | null;
  hasValidPhone: boolean;
  hasSufficientBalance: boolean;
  canWithdraw: boolean;
  blockingReasons: string[];
}

export interface WalletWithdrawalEvent {
  id: string;
  withdrawal_id: string;
  user_id: string;
  action: string;
  from_status: string;
  to_status: string;
  actor_id: string;
  actor_email?: string | null;
  payout_channel?: string | null;
  external_reference?: string | null;
  evidence_reference?: string | null;
  notes?: string | null;
  created_at: string;
}

export interface WalletWithdrawalRequest {
  id: string;
  request_reference: string;
  wallet_id: string;
  user_id: string;
  amount: number;
  currency: string;
  destination_phone: string;
  destination_name?: string | null;
  payout_method: string;
  payout_channel?: string | null;
  external_reference?: string | null;
  evidence_reference?: string | null;
  evidence_notes?: string | null;
  status:
    | 'PENDING'
    | 'APPROVED'
    | 'BATCHED'
    | 'PROCESSING'
    | 'RECONCILIATION_REQUIRED'
    | 'COMPLETED'
    | 'REVERSAL_PENDING'
    | 'REVERSAL_RECONCILIATION_REQUIRED'
    | 'REJECTED'
    | 'FAILED'
    | 'CANCELLED'
    | 'REVERSED';
  payout_batch_id?: string | null;
  payout_item_id?: string | null;
  reserve_tx_id?: string | null;
  disburse_tx_id?: string | null;
  reversal_tx_id?: string | null;
  reversed_payout_tx_id?: string | null;
  failure_reason?: string | null;
  review_notes?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  approved_by_email?: string | null;
  processed_by?: string | null;
  processed_at?: string | null;
  processed_by_email?: string | null;
  verified_by?: string | null;
  verified_at?: string | null;
  verified_by_email?: string | null;
  verification_notes?: string | null;
  reconciled_by?: string | null;
  reconciled_at?: string | null;
  reconciled_by_email?: string | null;
  reconciliation_notes?: string | null;
  rejected_by?: string | null;
  rejected_at?: string | null;
  rejected_by_email?: string | null;
  failed_by?: string | null;
  failed_at?: string | null;
  failed_by_email?: string | null;
  reversal_reason?: string | null;
  reversed_by?: string | null;
  reversed_at?: string | null;
  reversed_by_email?: string | null;
  reversal_external_reference?: string | null;
  reversal_status?: string | null;
  reversal_submitted_by?: string | null;
  reversal_submitted_at?: string | null;
  reversal_verified_by?: string | null;
  reversal_verified_at?: string | null;
  reversal_verification_notes?: string | null;
  reversal_evidence_reference?: string | null;
  reversal_evidence_source?: 'MANUALLY_VERIFIED_EVIDENCE' | 'PROVIDER_CONFIRMED_EVIDENCE' | string | null;
  reversal_verification_mode?: 'ADMIN_MANUAL_REVIEW' | 'PROVIDER_API_CONFIRMED' | 'UNVERIFIED_PROVIDER_CLAIM' | string | null;
  reversal_provider_api_confirmed?: boolean;
  reversal_evidence_original_name?: string | null;
  reversal_evidence_mime_type?: string | null;
  reversal_evidence_size_bytes?: number | null;
  reversal_evidence_sha256?: string | null;
  has_reversal_evidence?: boolean;
  reversal_evidence_url?: string | null;
  reversal_reconciled_by?: string | null;
  reversal_reconciled_at?: string | null;
  reversal_reconciliation_notes?: string | null;
  events?: WalletWithdrawalEvent[];
  created_at: string;
  updated_at?: string;
  member_email?: string;
  first_name?: string;
  last_name?: string;
  wallet_status?: string;
}

export interface WalletDepositEvent {
  id: string;
  deposit_id: string;
  user_id: string;
  action: string;
  from_status: string;
  to_status: string;
  actor_id: string;
  actor_email?: string | null;
  notes?: string | null;
  metadata?: string | null;
  created_at: string;
}

export type MemberDepositMethod =
  | 'BANK_TRANSFER_USD'
  | 'MOBILE_MONEY_USD_AGENT'
  | 'CARD_MANUAL_RECEIPT_USD'
  | 'CASH_OFFICE_USD';

export interface WalletDepositRequest {
  id: string;
  request_reference: string;
  wallet_id: string;
  user_id: string;
  amount: number;
  currency: string;
  payment_method: MemberDepositMethod | string;
  external_reference: string;
  evidence_required: number | boolean;
  has_evidence?: boolean;
  evidence_original_name?: string | null;
  evidence_mime_type?: string | null;
  evidence_size_bytes?: number | null;
  evidence_sha256?: string | null;
  notes?: string | null;
  status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | string;
  review_reason?: string | null;
  reviewed_by?: string | null;
  reviewed_by_email?: string | null;
  reviewed_at?: string | null;
  posted_transaction_id?: string | null;
  posted_transaction_reference?: string | null;
  idempotency_key?: string | null;
  created_at: string;
  updated_at?: string | null;
  member_email?: string;
  first_name?: string | null;
  last_name?: string | null;
  wallet_status?: string;
  events?: WalletDepositEvent[];
}

export interface TreasuryReconciliationReport {
  generatedAt: string;
  operationalCurrency: string;
  actualCashHeld: {
    externalCashInflowsUsd: number;
    memberManualDepositsApprovedUsd: number;
    memberManualDepositsApprovedCount: number;
    memberManualDepositsPendingUsd: number;
    memberManualDepositsPendingCount: number;
    clientDepositsSuccessfulUsd: number;
    companyFundsNetFundedUsd: number;
    membershipExternalRevenueUsd: number;
    adminDirectExternalFundingUsd: number;
    externalCashOutflowsUsd: number;
    settledManualWithdrawalsUsd: number;
    settledBatchPayoutsUsd: number;
    reversedWithdrawalsReturnedUsd: number;
    netActualCashHeldUsd: number;
  };
  liabilitiesAndReserves: {
    memberWalletCount: number;
    memberAvailableUsd: number;
    memberPromotionalUsd: number;
    memberReservedPayoutUsd: number;
    memberPendingTaskObligationsUsd: number;
    memberTotalWalletLiabilitiesUsd: number;
    memberTotalPaidCumulativeUsd: number;
    clientEscrowAvailableUsd: number;
    clientEscrowReservedUsd: number;
    clientTotalEscrowLiabilitiesUsd: number;
    companyFundsRemainingUsd: number;
    companyFundsReservedUsd: number;
    companyFundsSpentUsd: number;
    companyTotalReservesUsd: number;
    referralMarketingAllocatedUsd: number;
    referralMarketingAvailableUsd: number;
    referralMarketingReservedUsd: number;
    referralMarketingDisbursedUsd: number;
    referralMarketingTotalReserveUsd: number;
    purchaseCommissionsCreditedUsd: number;
    purchaseCommissionsReversedUsd: number;
    totalCustomerAndClientLiabilitiesUsd: number;
    totalLiabilitiesAndReservesUsd: number;
  };
  internalActivityBreakdown: {
    taskRewardsApprovedUsd: number;
    promotionalCreditsUsd: number;
    promotionalDebitsUsd: number;
    membershipWalletPaidUsd: number;
    manualDepositsLedgerUsd: number;
    withdrawalsOpenReservedCount: number;
    withdrawalsOpenReservedUsd: number;
  };
  reconciliationStatus: {
    isTreasuryReconciled: boolean;
    cashMinusCustomerAndClientLiabilitiesUsd: number;
    cashMinusAllLiabilitiesAndReservesUsd: number;
    walletLedgerCheckedCount: number;
    walletLedgerDiscrepancyCount: number;
    unexplainedDifferenceCount: number;
    unexplainedDifferenceAbsTotalUsd: number;
    unexplainedDifferences: Array<{ code: string; description: string; amount: number }>;
  };
  legacyCurrenciesSummary: Array<{
    currency: string;
    wallet_count: number;
    available_balance: number;
    promotional_balance: number;
    reserved_payout_balance: number;
    total_paid_earnings: number;
  }>;
}

export interface WalletStatementPreview {
  statementReference: string;
  generatedAtIso: string;
  memberId: string;
  memberEmail: string;
  memberName: string;
  walletId: string;
  walletStatus: string;
  currency: string;
  periodType: string;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  openingBalanceRwf: number;
  totalCreditsRwf: number;
  totalDebitsRwf: number;
  closingBalanceRwf: number;
  promotionalBalanceRwf: number;
  reservedBalanceRwf: number;
  transactions: WalletTransaction[];
}

export interface WalletAdjustmentRequest {
  id: string;
  request_reference: string;
  wallet_id: string;
  user_id: string;
  action_type: 'MANUAL_CREDIT' | 'MANUAL_DEBIT' | 'CORRECTION' | 'COMPENSATING_REVERSAL';
  transaction_type: string;
  funding_classification?: string | null;
  funding_source_type: string;
  amount: number;
  currency: string;
  is_withdrawable: number;
  reason: string;
  external_reference?: string | null;
  target_transaction_id?: string | null;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  requires_dual_approval: number;
  requires_super_admin_approval?: number;
  threshold_rwf: number;
  requested_by: string;
  requested_by_email?: string | null;
  approved_by?: string | null;
  approved_by_email?: string | null;
  rejected_by?: string | null;
  rejected_by_email?: string | null;
  decision_notes?: string | null;
  posted_transaction_id?: string | null;
  member_email?: string;
  first_name?: string;
  last_name?: string;
  created_at: string;
  decided_at?: string | null;
}

export interface WalletFreezeEvent {
  id: string;
  wallet_id: string;
  user_id: string;
  action: 'FREEZE' | 'UNFREEZE';
  reason: string;
  actor_id: string;
  actor_email?: string | null;
  member_email?: string;
  created_at: string;
}

export interface AdminWalletSearchResult extends Wallet {
  email: string;
  user_status: string;
  phone_number?: string | null;
  first_name?: string;
  last_name?: string;
  momo_number?: string | null;
  kyc_status?: string;
}

export type AnalyticsRangeKey = '7d' | '30d' | '90d' | '12m' | 'custom';

export interface AnalyticsRangeParams {
  range: AnalyticsRangeKey;
  startDate?: string;
  endDate?: string;
}

export interface WalletDistributionSegment {
  key: string;
  label: string;
  amountRwf: number;
  percentage: number;
  color: string;
}

export interface AdminAnalyticsOverviewResponse {
  scope: 'ADMIN';
  currency: 'USD' | string;
  primaryLaunchCurrency?: string;
  range: AnalyticsRangeKey;
  granularity: 'day' | 'month';
  startDate: string;
  endDate: string;
  generatedAt: string;
  kpis: {
    totalVerifiedClientFundingRwf: number;
    periodVerifiedClientFundingRwf: number;
    totalVerifiedPlatformRevenueRwf: number;
    periodVerifiedPlatformRevenueRwf: number;
    totalVerifiedMemberTaskEarningsRwf: number;
    periodVerifiedMemberTaskEarningsRwf: number;
    totalMemberWalletLiabilitiesRwf: number;
    withdrawableWalletLiabilitiesRwf: number;
    totalCompletedWithdrawalsRwf: number;
    pendingWithdrawalValueRwf: number;
    pendingWithdrawalCount: number;
    activeMembersCount: number;
    totalRegisteredMembersCount: number;
    activeExternalClientsCount: number;
    marketingBudgetAvailableRwf: number;
    marketingBudgetDisbursedRwf: number;
  };
  financialPerformanceSeries: Array<{
    bucket: string;
    label: string;
    verifiedClientFundingRwf: number;
    verifiedPlatformRevenueRwf: number;
    verifiedMemberTaskEarningsRwf: number;
  }>;
  walletCashFlowSeries: Array<{
    bucket: string;
    label: string;
    verifiedCreditsRwf: number;
    verifiedCreditsCount: number;
    completedWithdrawalsRwf: number;
    completedWithdrawalsCount: number;
    approvedAdjustmentsRwf: number;
    approvedAdjustmentsCount: number;
    promotionalCreditsRwf: number;
    promotionalCreditsCount: number;
  }>;
  walletCashFlowTotals: {
    verifiedCredits: { amountRwf: number; txCount: number };
    completedWithdrawals: { amountRwf: number; txCount: number };
    approvedAdjustments: { amountRwf: number; netDeltaRwf: number; txCount: number };
    promotionalCredits: { amountRwf: number; txCount: number };
  };
  walletDistribution: {
    totalRwf: number;
    withdrawableLiabilitiesRwf: number;
    walletCount: number;
    segments: WalletDistributionSegment[];
  };
  memberAcquisitionSeries: Array<{
    bucket: string;
    label: string;
    newRegistrations: number;
    activatedPaidSubscriptions: number;
  }>;
  memberAcquisitionSummary: {
    totalRegisteredMembers: number;
    activePayingMembers: number;
    kycApprovedMembers: number;
    suspendedMembers: number;
    periodRegistrations: number;
    periodSubscriptionsActivated: number;
  };
  taskMarketplace: {
    totalTasks: number;
    tasksPublished: number;
    tasksWithAvailableSlots: number;
    tasksCompleted: number;
    clientTasksAwaitingApproval: number;
    submissionsAwaitingQaReview: number;
    closedOrSuspendedTasks: number;
    budgets: {
      totalAllocatedRwf: number;
      totalDisbursedRwf: number;
      totalRemainingRwf: number;
      totalReleasedOrRefundedRwf: number;
      company: {
        taskCount: number;
        allocatedRwf: number;
        disbursedRwf: number;
        remainingRwf: number;
        releasedOrRefundedRwf: number;
      };
      client: {
        taskCount: number;
        allocatedRwf: number;
        disbursedRwf: number;
        remainingRwf: number;
        releasedOrRefundedRwf: number;
      };
    };
    categories: Array<{
      id: string;
      name: string;
      totalTasks: number;
      activeTasks: number;
      completedTasks: number;
      disbursedRwf: number;
    }>;
  };
  withdrawalMonitoring: {
    statuses: Array<{
      status: string;
      label: string;
      count: number;
      amountRwf: number;
      color: string;
    }>;
    pendingValueRwf: number;
    pendingCount: number;
    completedRequestWithdrawalsRwf: number;
    completedBatchPayoutsRwf: number;
    totalHistoricalDisbursedRwf: number;
    fridayBatches: {
      totalBatches: number;
      completedBatches: number;
      openBatches: number;
    };
  };
  walletCurrencyBreakdown?: Array<{
    currency: string;
    walletCount: number;
    availableTotal?: number;
    reservedTotal?: number;
    totalAvailable: number;
    totalPromotional: number;
    totalReserved: number;
    totalPaid: number;
  }>;
}

export type BusinessRecordType =
  | 'VERIFIED_PUBLIC_INSTITUTION'
  | 'VERIFIED_PUBLIC_BUSINESS'
  | 'UNVERIFIED_PROSPECT';

export type DirectoryVerificationStatus =
  | 'PENDING_REVIEW'
  | 'VERIFIED'
  | 'REJECTED'
  | 'ARCHIVED';

export interface DirectoryCategoryMeta {
  code: string;
  labelFr: string;
  labelLn: string;
  labelEn: string;
  verifiedCount?: number;
}

export interface BusinessDirectoryEntry {
  id: string;
  business_name: string;
  category_code: string;
  record_type: BusinessRecordType;
  verification_status: DirectoryVerificationStatus;
  location_city: string;
  location_commune: string;
  public_address?: string | null;
  website_url?: string | null;
  public_phone?: string | null;
  public_email?: string | null;
  description?: string | null;
  source_url?: string | null;
  evidence_type?: string | null;
  verification_notes?: string | null;
  next_review_at?: string | null;
  last_checked_at?: string | null;
  notes?: string | null;
  import_batch_id?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  categoryMeta?: DirectoryCategoryMeta | null;
  created_at: string;
  updated_at: string;
}

export interface DirectoryImportBatch {
  id: string;
  imported_by?: string | null;
  imported_by_email?: string | null;
  source_label: string;
  total_rows: number;
  queued_rows: number;
  rejected_rows: number;
  duplicate_rows: number;
  status: string;
  validation_report_json?: string | null;
  created_at: string;
}

export interface BusinessDirectoryQueryResponse {
  items: BusinessDirectoryEntry[];
  categories: DirectoryCategoryMeta[];
  communes: string[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  summaryBreakdown: Array<{
    recordType: BusinessRecordType;
    verificationStatus: DirectoryVerificationStatus;
    count: number;
  }>;
}

export interface PesapalGatewayStatus {
  enabled?: boolean;
  mode: 'test' | 'sandbox' | 'live' | string;
  modeLabel: 'DISABLED' | 'TEST' | 'SANDBOX' | 'LIVE' | string;
  operationalStatus:
    | 'TEMPORARILY_UNAVAILABLE'
    | 'VERIFIED_LIVE'
    | 'PENDING_LIVE_USD_VERIFICATION'
    | 'MISSING_LIVE_CREDENTIALS'
    | 'SANDBOX_ONLY'
    | 'TEST_HARNESS_ONLY'
    | string;
  liveUsdVerified: boolean;
  credentialsConfigured: boolean;
  isConfiguredForLive: boolean;
  isSandboxMode: boolean;
  supportedCurrency: 'USD';
  collectionOnly: boolean;
  supportsDisbursements: boolean;
  supportedChannels?: string[];
  notes?: string;
  callbackUrl?: string;
  environment?: string;
}

export interface PaymentCompatibilityEntry {
  method: string;
  label: string;
  supported: boolean;
  operational?: boolean;
  status: string;
  reason?: string;
}

export interface MemberAnalyticsResponse {
  scope: 'MEMBER';
  userId: string;
  currency: 'USD' | string;
  range: AnalyticsRangeKey;
  granularity: 'day' | 'month';
  startDate: string;
  endDate: string;
  generatedAt: string;
  kpis: {
    availableBalanceRwf: number;
    pendingEarningsRwf: number;
    reservedForWithdrawalRwf: number;
    approvedLifetimeEarningsRwf: number;
    approvedTaskEarningsRwf: number;
    referralCommissionsRwf: number;
    totalWithdrawnRwf: number;
    promotionalCreditsBalanceRwf: number;
    membershipPaymentsTotalRwf: number;
  };
  earningsSeries: Array<{
    bucket: string;
    label: string;
    taskRewardsRwf: number;
    referralCommissionsRwf: number;
    totalEarnedRwf: number;
  }>;
  walletActivitySeries: Array<{
    bucket: string;
    label: string;
    creditsRwf: number;
    creditsCount: number;
    completedWithdrawalsRwf: number;
    completedWithdrawalsCount: number;
    reversalsRwf: number;
    reversalsCount: number;
    refundsRwf: number;
    refundsCount: number;
    adjustmentsRwf: number;
    adjustmentsCount: number;
    promotionalCreditsRwf: number;
    promotionalCreditsCount: number;
  }>;
  walletActivityTotals: {
    credits: { amountRwf: number; txCount: number };
    completedWithdrawals: { amountRwf: number; txCount: number };
    reversals: { amountRwf: number; txCount: number };
    refunds: { amountRwf: number; txCount: number };
    adjustments: { amountRwf: number; netDeltaRwf: number; txCount: number };
    promotionalCredits: { amountRwf: number; txCount: number };
  };
  walletDistribution: {
    totalRwf: number;
    segments: WalletDistributionSegment[];
  };
  monthlyEarningsSeries: Array<{
    bucket: string;
    label: string;
    taskRewardsRwf: number;
    referralCommissionsRwf: number;
    totalEarnedRwf: number;
  }>;
  activitySummary: {
    totalAssignments: number;
    activeAssignments: number;
    completedAssignments: number;
    totalSubmissions: number;
    approvedSubmissions: number;
    pendingSubmissions: number;
    rejectedSubmissions: number;
    totalReferrals: number;
    paidReferrals: number;
  };
}

export interface ClientAnalyticsResponse {
  scope: 'CLIENT';
  clientId: string;
  businessName: string;
  currency: 'USD' | string;
  range: AnalyticsRangeKey;
  granularity: 'day' | 'month';
  startDate: string;
  endDate: string;
  generatedAt: string;
  kpis: {
    totalVerifiedFundingRwf: number;
    availablePrepaidBalanceRwf: number;
    reservedTaskBudgetRwf: number;
    spentTaskBudgetRwf: number;
    refundedTaskBudgetRwf: number;
    activeTasksCount: number;
  };
  depositHistorySeries: Array<{
    bucket: string;
    label: string;
    initiatedPendingRwf: number;
    initiatedPendingCount: number;
    confirmedSuccessfulRwf: number;
    confirmedSuccessfulCount: number;
    failedOrRefundedRwf: number;
    failedOrRefundedCount: number;
    verifiedRewardsDisbursedRwf: number;
  }>;
  depositSummary: {
    initiatedPendingRwf: number;
    initiatedPendingCount: number;
    confirmedSuccessfulRwf: number;
    confirmedSuccessfulCount: number;
    failedOrRefundedRwf: number;
    failedOrRefundedCount: number;
  };
  fundingDistribution: {
    totalRwf: number;
    segments: WalletDistributionSegment[];
  };
  taskSpendingBreakdown: {
    totalBudgetAllocatedRwf: number;
    verifiedRewardsPaidRwf: number;
    remainingTaskBudgetRwf: number;
    releasedOrRefundedRwf: number;
    topTasks: Array<{
      id: string;
      title: string;
      status: string;
      approvalStatus: string;
      maxAssignments: number;
      completedAssignments: number;
      allocatedRwf: number;
      disbursedRwf: number;
      remainingRwf: number;
    }>;
  };
  taskPerformance: {
    totalTasksCreated: number;
    draftTasks: number;
    pendingApprovalTasks: number;
    publishedActiveTasks: number;
    completedTasks: number;
    rejectedOrChangesTasks: number;
    cancelledOrSuspendedTasks: number;
    submissions: {
      total: number;
      approved: number;
      pending: number;
      rejected: number;
      revisionRequested: number;
    };
  };
}

export type CompanyFundStatus =
  | 'DRAFT'
  | 'PENDING_VERIFICATION'
  | 'PENDING_APPROVAL'
  | 'ACTIVE'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'DEPLETED'
  | 'CLOSED';

export type CompanyFundTxType =
  | 'ALLOCATION_REGISTERED'
  | 'ALLOCATION_ACTIVATED'
  | 'TASK_BUDGET_RESERVED'
  | 'TASK_BUDGET_SPENT'
  | 'TASK_BUDGET_RELEASED'
  | 'CLOSURE_ADJUSTMENT';

export interface CompanyFundingAllocation {
  id: string;
  fund_reference?: string | null;
  source_name: string;
  allocated_amount: number;
  remaining_amount: number;
  reserved_amount: number;
  spent_amount: number;
  released_amount: number;
  adjusted_amount: number;
  currency: string;
  status: CompanyFundStatus;
  funding_purpose?: string | null;
  contract_reference?: string | null;
  actual_funding_date?: string | null;
  evidence_reference?: string | null;
  evidence_notes?: string | null;
  notes?: string | null;
  created_by?: string | null;
  created_by_email?: string | null;
  submitted_by?: string | null;
  submitted_by_email?: string | null;
  submitted_at?: string | null;
  verified_by?: string | null;
  verified_by_email?: string | null;
  verified_at?: string | null;
  verification_notes?: string | null;
  approved_by?: string | null;
  approved_by_email?: string | null;
  approved_at?: string | null;
  approval_notes?: string | null;
  rejected_by?: string | null;
  rejected_by_email?: string | null;
  rejected_at?: string | null;
  rejection_reason?: string | null;
  suspended_by?: string | null;
  suspended_by_email?: string | null;
  suspended_at?: string | null;
  suspension_reason?: string | null;
  closed_by?: string | null;
  closed_by_email?: string | null;
  closed_at?: string | null;
  closure_reason?: string | null;
  updated_by?: string | null;
  linked_tasks_count?: number;
  created_at: string;
  updated_at?: string;
}

export interface CompanyFundingCurrencyBucket {
  currency: string;
  totalAllocationsCount: number;
  activeCount: number;
  depletedCount: number;
  verifiedAllocated: number;
  authorizedOriginal: number;
  activeAvailableReserve: number;
  reservedInTasks: number;
  spentRewards: number;
  releasedFromTasks: number;
  adjustedClosed: number;
  remainingBalance: number;
}

export interface CompanyFundingSummary {
  totalAllocationsCount: number;
  activeCount: number;
  pendingVerificationCount: number;
  pendingApprovalCount: number;
  draftCount: number;
  suspendedCount: number;
  depletedCount: number;
  rejectedCount: number;
  closedCount: number;
  verifiedAllocatedRwf?: number;
  authorizedOriginalRwf: number;
  activeAvailableReserveRwf: number;
  reservedInTasksRwf: number;
  spentRewardsRwf: number;
  releasedFromTasksRwf: number;
  adjustedClosedRwf: number;
  summaryByCurrency?: Record<string, CompanyFundingCurrencyBucket>;
}

export interface CompanyFundTransaction {
  id: string;
  fund_id: string;
  transaction_reference: string;
  transaction_type: CompanyFundTxType;
  amount: number;
  currency: string;
  available_before: number;
  available_after: number;
  reserved_before: number;
  reserved_after: number;
  spent_before: number;
  spent_after: number;
  released_before: number;
  released_after: number;
  task_id?: string | null;
  task_title?: string | null;
  submission_id?: string | null;
  actor_id: string;
  actor_email?: string | null;
  notes?: string | null;
  evidence_reference?: string | null;
  metadata_json?: string | null;
  idempotency_key: string;
  created_at: string;
}

export interface CompanyFundEvent {
  id: string;
  fund_id: string;
  event_type: string;
  from_status?: string | null;
  to_status: string;
  actor_id: string;
  actor_email?: string | null;
  actor_role?: string | null;
  notes?: string | null;
  evidence_reference?: string | null;
  metadata_json?: string | null;
  created_at: string;
}

export interface CompanyFundReconciliation {
  fundId: string;
  fundReference: string;
  status: string;
  isBalanced: boolean;
  discrepancies: string[];
  balances: {
    allocatedAmountRwf: number;
    remainingAmountRwf: number;
    reservedAmountRwf: number;
    spentAmountRwf: number;
    releasedAmountRwf: number;
    adjustedAmountRwf: number;
  };
  ledgerTotals: {
    totalReservedRwf: number;
    totalSpentRwf: number;
    totalReleasedRwf: number;
    totalAdjustedRwf: number;
  };
  linkedTasksTotals: {
    taskCount: number;
    tasksAllocatedRwf: number;
    tasksReservedRwf: number;
    tasksDisbursedRwf: number;
    tasksReleasedRwf: number;
  };
}

export interface AdminCompanyTask {
  id: string;
  category_id: string;
  category_name?: string;
  funding_source_id?: string | null;
  funding_source_name?: string | null;
  fund_reference?: string | null;
  fund_currency?: string | null;
  title: string;
  description: string;
  reward_amount: number;
  currency: string;
  max_assignments: number;
  active_assignments_count: number;
  completed_assignments_count: number;
  total_budget?: number;
  total_allocated?: number;
  reserved_amount?: number;
  disbursed_amount?: number;
  released_amount?: number;
  funding_status?: string;
  status: string;
  review_notes?: string | null;
  created_at: string;
  cancelled_at?: string | null;
}

export type AdminModuleKey =
  | 'OVERVIEW'
  | 'REVIEWS'
  | 'PAYOUTS'
  | 'WALLETS'
  | 'COMPANY_FUNDING'
  | 'MEMBERS'
  | 'CLIENTS'
  | 'CLIENT_TASKS'
  | 'REFERRALS'
  | 'FRAUD'
  | 'DIRECTORY'
  | 'AUDIT'
  | 'USER_MANAGEMENT'
  | 'ROLES_PERMISSIONS'
  | 'DEPARTMENTS'
  | 'TESTS';

export interface RbacDepartment {
  id: string;
  code: string;
  name: string;
  nameFr?: string | null;
  nameEn?: string | null;
  nameLn?: string | null;
  description?: string;
  descriptionFr?: string;
  descriptionEn?: string;
  managerUserId?: string | null;
  managerEmail?: string | null;
  managerName?: string | null;
  isSystem: boolean;
  isActive: boolean;
  memberCount: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface RbacDepartmentMember {
  id: string;
  email: string;
  fullName: string;
  status: string;
  isManager: boolean;
  supervisorUserId?: string | null;
  supervisorEmail?: string | null;
  assignedAt?: string | null;
  roles: Array<{ roleId: string; roleName: string }>;
}

export interface RbacDepartmentHistoryEntry {
  id: string;
  userId: string;
  userEmail: string;
  userName: string;
  previousDepartmentId: string | null;
  previousDepartmentCode: string | null;
  previousDepartmentName: string | null;
  previousDepartmentNameFr: string | null;
  previousDepartmentNameEn: string | null;
  newDepartmentId: string | null;
  newDepartmentCode: string | null;
  newDepartmentName: string | null;
  newDepartmentNameFr: string | null;
  newDepartmentNameEn: string | null;
  previousSupervisorUserId: string | null;
  previousSupervisorEmail: string | null;
  newSupervisorUserId: string | null;
  newSupervisorEmail: string | null;
  assignedBy: string;
  assignedByEmail: string;
  reason: string;
  createdAt: string;
}

export interface RbacRole {
  id: string;
  roleCode: string;
  roleName: string;
  description: string;
  isSystemRole: boolean;
  isActive: boolean;
  activeUserCount: number;
  permissionCodes: string[];
  permissionIds: string[];
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface RbacPermission {
  id: string;
  code: string;
  name: string;
  module: string;
  description: string;
}

export interface RbacUserRoleEntry {
  roleId: string;
  roleName: string;
  assignedBy?: string | null;
  assignedAt?: string | null;
  expiresAt?: string | null;
  isActive: boolean;
  reason?: string | null;
}

export interface RbacUserSummary {
  id: string;
  email: string;
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  fullName: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED' | string;
  accountType: AccountType;
  lastLoginAt?: string | null;
  createdBy?: string | null;
  createdByEmail?: string | null;
  city: string;
  countryCode?: string;
  preferredLanguage?: string;
  hasStaffRole: boolean;
  departmentId?: string | null;
  departmentCode?: string | null;
  departmentName?: string | null;
  departmentNameFr?: string | null;
  departmentNameEn?: string | null;
  departmentActive?: boolean | null;
  supervisorUserId?: string | null;
  roles: RbacUserRoleEntry[];
  overrides: RbacPermissionOverride[];
  createdAt?: string | null;
}

export interface RbacUsersPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface RbacUsersSummaryCounts {
  total: number;
  byAccountType: Record<AccountType, number>;
  byStatus: {
    ACTIVE: number;
    SUSPENDED: number;
    DEACTIVATED: number;
  };
}

export interface RbacUsersListResponse {
  users: RbacUserSummary[];
  pagination?: RbacUsersPagination;
  summaryCounts?: RbacUsersSummaryCounts;
}

export interface RbacUserAccessDetail {
  user: {
    id: string;
    email: string;
    fullName: string;
    status: string;
  };
  department?: UserDepartmentSummary | null;
  assignedRoles: RbacUserRoleEntry[];
  overrides: RbacPermissionOverride[];
  effectivePermissions: string[];
  canAccessAdmin: boolean;
}

export interface RbacDelegationRoleOption {
  id: string;
  roleCode: string;
  roleName: string;
  description: string;
  isSystemRole: boolean;
  category: 'MEMBER' | 'CLIENT' | 'OPERATIONAL' | 'FINANCIAL' | 'COMPLIANCE' | 'ADMINISTRATIVE';
  canAssign: boolean;
  blockReason: string | null;
}

export interface RbacDelegationOptions {
  isSuperAdmin: boolean;
  creatableAccountTypes: AccountType[];
  assignableRoles: RbacDelegationRoleOption[];
  canAssignDepartments: boolean;
  canUpdateUsers: boolean;
  canSuspendUsers: boolean;
  canManageOverrides: boolean;
}

export interface RbacUserHistoryEntry {
  id: string;
  source: 'RBAC' | 'AUTH_AUDIT' | 'DEPARTMENT';
  action: string;
  actorEmail: string | null;
  summary: string;
  reason: string | null;
  createdAt: string;
}

export interface AdminRbacAuditLog {
  id: string;
  actor_user_id: string;
  actor_email?: string | null;
  actor_role_snapshot?: string | null;
  action: string;
  module: string;
  target_user_id?: string | null;
  target_email?: string | null;
  target_role_id?: string | null;
  permission_code?: string | null;
  old_value?: string | null;
  new_value?: string | null;
  old_value_json?: string | null;
  new_value_json?: string | null;
  reason?: string | null;
  ip_address?: string | null;
  user_agent?: string | null;
  created_at: string;
}

export interface StagingFixturesReport {
  stagingOnly: true;
  readOnly: true;
  isolatedFromLiveLedger: true;
  environment: string;
  database: string;
  compatibilityReason: string;
  tasks: Array<{
    id: string;
    title: string;
    category_id: string | null;
    status: string;
    approval_status: string | null;
    reward_amount: number;
    currency: string;
    max_assignments: number;
    current_assignments: number;
    is_demo: number;
    is_demo_enabled: number;
    created_at: string | null;
  }>;
  taskTotalCount: number;
  taskStatusCounts: Array<{ status: string; count: number }>;
  businesses: Array<{
    id: string;
    business_name: string;
    category_code: string | null;
    record_type: string | null;
    verification_status: string | null;
    location_commune: string | null;
    is_demo: number;
    created_at: string | null;
  }>;
  businessTotalCount: number;
  businessStatusCounts: Array<{ recordType: string; verificationStatus: string; count: number }>;
  demoUsersCount: number;
  isolation: {
    realMarketplaceExcludesDemo: boolean;
    publicDirectoryExcludesDemo: boolean;
    demoAccountsBlockedFromFinancialOps: boolean;
    demoTasksInRealFeedCount: number;
    demoBusinessesInPublicFeedCount: number;
    demoWalletTransactionsCount: number;
  };
}
