import {
  User,
  MembershipPlan,
  Task,
  TaskCategory,
  TaskAssignment,
  TaskSubmission,
  Wallet,
  WalletTransaction,
  PayoutBatch,
  AuditLog,
  FraudFlag,
  Dispute,
  MembershipPayment,
  ExternalClient,
  ClientFundingAccount,
  ClientDeposit,
  ClientFundingTransaction,
  ClientFundingReconciliation,
  ClientTask,
  ClientTasksSummary,
  TaskApprovalEvent,
  AdminClientTaskStats,
  TaskAttachment,
  ReferralMeResponse,
  WalletBalanceSummary,
  WalletWithdrawalEligibility,
  WalletWithdrawalRequest,
  WalletDepositRequest,
  TreasuryReconciliationReport,
  WalletStatementPreview,
  WalletAdjustmentRequest,
  WalletFreezeEvent,
  AdminWalletSearchResult,
  AnalyticsRangeParams,
  AdminAnalyticsOverviewResponse,
  MemberAnalyticsResponse,
  ClientAnalyticsResponse,
  CompanyFundingAllocation,
  CompanyFundingSummary,
  CompanyFundTransaction,
  CompanyFundEvent,
  CompanyFundReconciliation,
  AdminCompanyTask,
  BusinessDirectoryEntry,
  BusinessDirectoryQueryResponse,
  DirectoryCategoryMeta,
  DirectoryImportBatch,
  PesapalGatewayStatus,
  PaymentCompatibilityEntry,
  AccountType,
  RbacRole,
  RbacPermission,
  RbacUserSummary,
  RbacUsersListResponse,
  RbacUserAccessDetail,
  RbacDelegationOptions,
  RbacUserHistoryEntry,
  RbacDepartment,
  RbacDepartmentMember,
  RbacDepartmentHistoryEntry,
  AdminRbacAuditLog,
  StagingFixturesReport,
} from './types.ts';
import { MARKET_CONFIG, SupportedLanguage } from './config/market.ts';

const SESSION_TOKEN_KEY = 'aurum_session_token';
const LANG_STORAGE_KEY = 'aurum_ui_lang';

let activeClientLanguage: SupportedLanguage = (() => {
  try {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(LANG_STORAGE_KEY);
      if (saved === 'fr' || saved === 'en' || saved === 'ln') return saved;
    }
  } catch {
    // ignore
  }
  return MARKET_CONFIG.defaultLanguage;
})();

export function setApiLanguage(lang: SupportedLanguage): void {
  activeClientLanguage = lang;
}

export function getApiLanguage(): SupportedLanguage {
  return activeClientLanguage;
}

export function getStoredToken(): string | null {
  try {
    return sessionStorage.getItem(SESSION_TOKEN_KEY) || localStorage.getItem(SESSION_TOKEN_KEY);
  } catch {
    return localStorage.getItem(SESSION_TOKEN_KEY);
  }
}

export function setStoredToken(token: string, rememberMe = true): void {
  try {
    localStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    if (rememberMe) {
      localStorage.setItem(SESSION_TOKEN_KEY, token);
    } else {
      sessionStorage.setItem(SESSION_TOKEN_KEY, token);
    }
  } catch {
    localStorage.setItem(SESSION_TOKEN_KEY, token);
  }
}

export function clearStoredToken(): void {
  try {
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {}
  try {
    localStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {}
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Aurum-Lang', activeClientLanguage);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(endpoint, {
    ...options,
    headers,
    credentials: 'same-origin',
  });

  if (!response.ok) {
    if (response.status === 401 && endpoint !== '/api/auth/login') {
      clearStoredToken();
    }
    let errorMsg = `Request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ''})`;
    try {
      const errorJson = await response.json();
      if (errorJson.error) errorMsg = errorJson.error;
      else if (errorJson.message) errorMsg = errorJson.message;
    } catch {
      // fallback
    }
    throw new Error(errorMsg);
  }

  return response.json() as Promise<T>;
}

async function downloadFile(endpoint: string, fallbackFilename: string): Promise<void> {
  const token = getStoredToken();
  const headers = new Headers();
  headers.set('X-Aurum-Lang', activeClientLanguage);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const response = await fetch(endpoint, { headers, credentials: 'same-origin' });
  if (!response.ok) {
    let errorMsg = `Download failed (${response.status})`;
    try {
      const errJson = await response.json();
      if (errJson.error) errorMsg = errJson.error;
    } catch {
      // ignore
    }
    throw new Error(errorMsg);
  }
  const blob = await response.blob();
  const disposition = response.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match?.[1] || fallbackFilename;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const api = {
  // System Features
  async getSystemFeatures(): Promise<{
    isProduction: boolean;
    googleAuthEnabled?: boolean;
    pesapalGateway?: PesapalGatewayStatus;
    market?: any;
    paymentCompatibility?: PaymentCompatibilityEntry[];
    payoutDay: string;
    currency: string;
    primaryCurrency?: string;
    primaryCurrencySymbol?: string;
    currencies?: string[];
    legacyCurrencies?: string[];
    minimumPayoutUsdCents?: number;
  }> {
    return request('/api/system/features');
  },

  // Auth
  async getGoogleAuthUrl(params: {
    intent: 'LOGIN' | 'REGISTER' | 'CLIENT_LOGIN';
    referralCode?: string;
    lang?: SupportedLanguage;
  }): Promise<{ configured: boolean; url: string; redirectUri: string }> {
    const query = new URLSearchParams({
      intent: params.intent,
      lang: params.lang || activeClientLanguage,
    });
    if (params.referralCode && params.referralCode.trim()) {
      query.set('referralCode', params.referralCode.trim().toUpperCase());
    }
    return request(`/api/auth/google/url?${query.toString()}`);
  },

  async login(
    email: string,
    password: string,
    rememberMe = false
  ): Promise<{ token: string; rememberMe?: boolean; sessionExpiresAt?: string; sessionTtlHours?: number }> {
    const res = await request<{
      success: boolean;
      token: string;
      rememberMe?: boolean;
      sessionExpiresAt?: string;
      sessionTtlHours?: number;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, rememberMe }),
    });
    setStoredToken(res.token, rememberMe);
    return res;
  },

  async register(data: {
    email: string;
    phoneNumber: string;
    password: string;
    firstName: string;
    lastName: string;
    nationalId?: string;
    city?: string;
    payoutPhone?: string;
    referralCode?: string;
    termsAccepted?: boolean;
    preferredLanguage?: SupportedLanguage;
  }): Promise<{ token: string; user: any; referralAttributed?: boolean }> {
    const res = await request<{ success: boolean; token: string; user: any; referralAttributed?: boolean }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        ...data,
        preferredLanguage: data.preferredLanguage || activeClientLanguage,
      }),
    });
    setStoredToken(res.token);
    return res;
  },

  async getMe(): Promise<{
    authenticated: boolean;
    preferredLanguage?: SupportedLanguage;
    user?: User;
    wallet?: Wallet | null;
    client?: ExternalClient | null;
    clientFundingAccount?: ClientFundingAccount | null;
    unreadNotificationsCount: number;
  }> {
    const token = getStoredToken();
    const headers = new Headers();
    headers.set('X-Aurum-Lang', activeClientLanguage);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await fetch('/api/auth/me', {
      headers,
      credentials: 'same-origin',
    });
    if (response.status === 401) {
      clearStoredToken();
      return { authenticated: false, unreadNotificationsCount: 0 };
    }
    if (!response.ok) {
      throw new Error(`Session check failed (${response.status})`);
    }
    return response.json();
  },

  async updatePreferredLanguage(
    language: SupportedLanguage
  ): Promise<{ success: boolean; preferredLanguage: SupportedLanguage; message: string }> {
    return request('/api/auth/language', {
      method: 'PATCH',
      body: JSON.stringify({ language }),
    });
  },

  async logout(): Promise<void> {
    try {
      await request('/api/auth/logout', { method: 'POST' });
    } finally {
      clearStoredToken();
    }
  },

  async changePassword(
    currentPassword: string,
    newPassword: string
  ): Promise<{ success: boolean; mustRotatePassword: boolean; passwordRotatedAt: string; message: string }> {
    return request('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  },

  async forgotPassword(email: string): Promise<{ success: boolean; message: string }> {
    return request('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  },

  async resetPassword(token: string, newPassword: string): Promise<{ success: boolean; message: string }> {
    return request('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, newPassword }),
    });
  },

  // Memberships
  async getPlans(): Promise<{ plans: MembershipPlan[] }> {
    return request('/api/memberships/plans');
  },

  async subscribe(
    planId: string,
    paymentMethod: 'CARD' | 'WALLET' | string = 'CARD',
    options?: { currency?: string; idempotencyKey?: string }
  ): Promise<any> {
    return request('/api/memberships/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        planId,
        paymentMethod,
        ...(options?.currency ? { currency: options.currency } : {}),
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      }),
    });
  },

  async verifyPesapalStatus(orderTrackingId: string): Promise<any> {
    return request(`/api/payments/pesapal/status?orderTrackingId=${encodeURIComponent(orderTrackingId)}`);
  },

  async cancelSubscription(reason?: string): Promise<any> {
    return request('/api/memberships/cancel', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // Tasks
  async getTasks(params?: {
    category?: string;
    search?: string;
    location?: string;
    workMode?: string;
    difficulty?: string;
    minReward?: number | string;
    maxReward?: number | string;
    status?: string;
    sort?: 'newest' | 'reward_desc' | 'reward_asc' | 'fastest' | string;
    page?: number;
    limit?: number;
  }): Promise<{
    tasks: Task[];
    pagination?: { page: number; limit: number; total: number; totalPages: number };
    filtersMeta?: { locations: string[] };
  }> {
    const searchParams = new URLSearchParams();
    if (params?.category && params.category !== 'ALL') searchParams.set('category', params.category);
    if (params?.search) searchParams.set('search', params.search);
    if (params?.location && params.location !== 'ALL') searchParams.set('location', params.location);
    if (params?.workMode && params.workMode !== 'ALL') searchParams.set('workMode', params.workMode);
    if (params?.difficulty && params.difficulty !== 'ALL') searchParams.set('difficulty', params.difficulty);
    if (params?.minReward !== undefined && params.minReward !== '') searchParams.set('minReward', String(params.minReward));
    if (params?.maxReward !== undefined && params.maxReward !== '') searchParams.set('maxReward', String(params.maxReward));
    if (params?.status && params.status !== 'ALL') searchParams.set('status', params.status);
    if (params?.sort) searchParams.set('sort', params.sort);
    if (params?.page) searchParams.set('page', String(params.page));
    if (params?.limit) searchParams.set('limit', String(params.limit));
    const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
    return request(`/api/tasks${query}`);
  },

  async getCategories(): Promise<{ categories: TaskCategory[] }> {
    return request('/api/tasks/categories');
  },

  async getTask(id: string): Promise<{ task: Task }> {
    return request(`/api/tasks/${id}`);
  },

  async assignTask(id: string): Promise<any> {
    return request(`/api/tasks/${id}/assign`, { method: 'POST' });
  },

  async cancelAssignment(assignmentId: string): Promise<any> {
    return request(`/api/tasks/assignments/${encodeURIComponent(assignmentId)}/cancel`, {
      method: 'POST',
    });
  },

  async getMyAssignments(): Promise<{ assignments: TaskAssignment[] }> {
    return request('/api/tasks/my/assignments');
  },

  async submitAssignment(id: string, data: { submissionText: string; evidenceUrl?: string; evidenceFileName?: string }): Promise<any> {
    return request(`/api/tasks/assignments/${id}/submit`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async createTask(data: {
    categoryId: string;
    fundingSourceId?: string;
    title: string;
    description: string;
    instructions: string;
    requiredQualifications?: string;
    rewardAmount: number;
    maxAssignments: number;
    estimatedMinutes?: number;
    deadlineHours?: number;
    evidenceRequirements: string;
  }): Promise<any> {
    return request('/api/tasks/admin/create', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Reviews
  async getPendingReviews(): Promise<{ pending: TaskSubmission[] }> {
    return request('/api/reviews/pending');
  },

  async submitReviewDecision(id: string, data: { verdict: 'APPROVED' | 'REJECTED' | 'REVISION_REQUESTED'; feedback: string; rejectionReasonCode?: string }): Promise<any> {
    return request(`/api/reviews/${id}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async flagFraud(submissionId: string, data: { flagType: string; severity?: string; notes?: string }): Promise<any> {
    return request(`/api/reviews/${submissionId}/flag-fraud`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Disputes
  async createDispute(submissionId: string, reason: string): Promise<any> {
    return request('/api/disputes/create', {
      method: 'POST',
      body: JSON.stringify({ submissionId, reason }),
    });
  },

  async getDisputes(): Promise<{ disputes: Dispute[] }> {
    return request('/api/disputes');
  },

  // Wallet & Separate Membership Payment History
  async getWalletSummary(): Promise<{
    wallet: Wallet;
    summary?: WalletBalanceSummary;
    transactions: WalletTransaction[];
    membershipPayments?: MembershipPayment[];
    withdrawalRequests?: WalletWithdrawalRequest[];
    depositRequests?: WalletDepositRequest[];
    withdrawalEligibility?: WalletWithdrawalEligibility;
  }> {
    return request('/api/wallet/summary');
  },

  async getMyDeposits(): Promise<{ deposits: WalletDepositRequest[] }> {
    return request('/api/wallet/deposits');
  },

  async requestMemberDeposit(data: {
    amount: number;
    paymentMethod: string;
    externalReference: string;
    evidenceBase64?: string;
    evidenceFileName?: string;
    evidenceMimeType?: string;
    notes?: string;
    idempotencyKey?: string;
  }): Promise<{
    success: boolean;
    idempotentReplay?: boolean;
    deposit: WalletDepositRequest;
    wallet: Wallet;
    message: string;
  }> {
    return request('/api/wallet/deposits/request', {
      method: 'POST',
      headers: data.idempotencyKey ? { 'Idempotency-Key': data.idempotencyKey } : undefined,
      body: JSON.stringify(data),
    });
  },

  async fetchDepositEvidenceObjectUrl(
    depositId: string,
    isAdmin = false
  ): Promise<{ objectUrl: string; mimeType: string }> {
    const endpoint = isAdmin
      ? `/api/admin/wallets/deposits/${encodeURIComponent(depositId)}/evidence`
      : `/api/wallet/deposits/${encodeURIComponent(depositId)}/evidence`;
    const token = getStoredToken();
    const headers = new Headers();
    headers.set('X-Aurum-Lang', activeClientLanguage);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await fetch(endpoint, { headers, credentials: 'same-origin' });
    if (!response.ok) {
      let errorMsg = `Failed to load evidence (${response.status})`;
      try {
        const errJson = await response.json();
        if (errJson.error) errorMsg = errJson.error;
      } catch {
        // ignore
      }
      throw new Error(errorMsg);
    }
    const blob = await response.blob();
    return {
      objectUrl: URL.createObjectURL(blob),
      mimeType: response.headers.get('Content-Type') || blob.type || 'application/octet-stream',
    };
  },

  async getMembershipPayments(): Promise<{ payments: MembershipPayment[] }> {
    return request('/api/memberships/payments');
  },

  async getTransactions(params?: {
    page?: number;
    pageSize?: number;
    search?: string;
    category?: string;
    type?: string;
    direction?: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
  }): Promise<{
    transactions: WalletTransaction[];
    pagination?: { page: number; pageSize: number; total: number; totalPages: number };
  }> {
    const q = new URLSearchParams();
    if (params?.page) q.set('page', String(params.page));
    if (params?.pageSize) q.set('pageSize', String(params.pageSize));
    if (params?.search) q.set('search', params.search);
    if (params?.category && params.category !== 'ALL') q.set('category', params.category);
    if (params?.type && params.type !== 'ALL') q.set('type', params.type);
    if (params?.direction && params.direction !== 'ALL') q.set('direction', params.direction);
    if (params?.status && params.status !== 'ALL') q.set('status', params.status);
    if (params?.fromDate) q.set('fromDate', params.fromDate);
    if (params?.toDate) q.set('toDate', params.toDate);
    const qs = q.toString();
    return request(`/api/wallet/transactions${qs ? `?${qs}` : ''}`);
  },

  async getWalletTransactionDetail(id: string): Promise<{ transaction: WalletTransaction }> {
    return request(`/api/wallet/transactions/${encodeURIComponent(id)}`);
  },

  async getWalletStatementPreview(params: {
    period: string;
    startDate?: string;
    endDate?: string;
  }): Promise<{ statement: WalletStatementPreview }> {
    const q = new URLSearchParams({ period: params.period });
    if (params.startDate) q.set('startDate', params.startDate);
    if (params.endDate) q.set('endDate', params.endDate);
    return request(`/api/wallet/statements/preview?${q.toString()}`);
  },

  async downloadWalletStatement(params: {
    period: string;
    format: 'pdf' | 'csv';
    startDate?: string;
    endDate?: string;
  }): Promise<void> {
    const q = new URLSearchParams({ period: params.period, format: params.format });
    if (params.startDate) q.set('startDate', params.startDate);
    if (params.endDate) q.set('endDate', params.endDate);
    return downloadFile(
      `/api/wallet/statements/download?${q.toString()}`,
      `AURUM_Wallet_Statement_${params.period}.${params.format}`
    );
  },

  async getMyWithdrawals(): Promise<{ withdrawals: WalletWithdrawalRequest[] }> {
    return request('/api/wallet/withdrawals');
  },

  async requestWithdrawal(data: {
    amount: number;
    destinationPhone?: string;
    idempotencyKey?: string;
  }): Promise<{
    success: boolean;
    withdrawal: WalletWithdrawalRequest;
    wallet: Wallet;
    message: string;
  }> {
    return request('/api/wallet/withdrawals/request', {
      method: 'POST',
      headers: data.idempotencyKey ? { 'Idempotency-Key': data.idempotencyKey } : undefined,
      body: JSON.stringify(data),
    });
  },

  async cancelWithdrawal(withdrawalId: string): Promise<{
    success: boolean;
    withdrawal: WalletWithdrawalRequest;
    wallet: Wallet;
    message: string;
  }> {
    return request(`/api/wallet/withdrawals/${encodeURIComponent(withdrawalId)}/cancel`, {
      method: 'POST',
    });
  },

  // Payouts
  async getPayoutSchedule(): Promise<any> {
    return request('/api/payouts/schedule');
  },

  async getPayoutBatches(): Promise<{ batches: PayoutBatch[] }> {
    return request('/api/payouts/batches');
  },

  async generatePayoutBatch(currency: 'USD' = 'USD'): Promise<any> {
    return request('/api/payouts/batches/generate', {
      method: 'POST',
      body: JSON.stringify({ currency }),
    });
  },

  async approvePayoutBatch(id: string): Promise<any> {
    return request(`/api/payouts/batches/${id}/approve`, { method: 'POST' });
  },

  async executePayoutBatch(
    id: string,
    data?: { externalBatchReference: string; payoutChannel?: string }
  ): Promise<any> {
    return request(`/api/payouts/batches/${id}/execute`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    });
  },

  // Admin
  async getAdminOverview(): Promise<any> {
    return request('/api/admin/overview');
  },

  async getAdminMembers(): Promise<{ members: any[] }> {
    return request('/api/admin/members');
  },

  async updateMemberStatus(id: string, status: 'ACTIVE' | 'SUSPENDED'): Promise<any> {
    return request(`/api/admin/members/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  },

  async updateMemberKYC(id: string, status: 'VERIFIED' | 'REJECTED', reason?: string): Promise<any> {
    return request(`/api/admin/members/${id}/kyc`, {
      method: 'PATCH',
      body: JSON.stringify({ status, reason }),
    });
  },

  async getAuditLogs(): Promise<{ logs: AuditLog[] }> {
    return request('/api/admin/audit-logs');
  },

  async getFraudFlags(): Promise<{ flags: FraudFlag[] }> {
    return request('/api/admin/fraud-flags');
  },

  async getSettings(): Promise<{ settings: any[] }> {
    return request('/api/admin/settings');
  },

  async updateSetting(settingKey: string, settingValue: any): Promise<any> {
    return request('/api/admin/settings', {
      method: 'PATCH',
      body: JSON.stringify({ settingKey, settingValue }),
    });
  },

  // Automated Tests
  async runAutomatedTests(): Promise<any> {
    return request('/api/tests/run');
  },

  // Notifications
  async getNotifications(): Promise<{ notifications: any[] }> {
    return request('/api/notifications');
  },

  // External Client Portal & Prepaid Funding (Phase 1)
  async registerClient(data: {
    businessName: string;
    clientType?: 'BUSINESS' | 'INDIVIDUAL';
    contactPerson: string;
    email: string;
    phoneNumber: string;
    country: string;
    businessDescription: string;
    password: string;
    referralCode?: string;
    preferredLanguage?: SupportedLanguage;
  }): Promise<{
    success: boolean;
    token: string;
    user: any;
    client: ExternalClient;
    fundingAccount: ClientFundingAccount;
  }> {
    const res = await request<any>('/api/clients/register', {
      method: 'POST',
      body: JSON.stringify({
        ...data,
        preferredLanguage: data.preferredLanguage || activeClientLanguage,
      }),
    });
    setStoredToken(res.token);
    return res;
  },

  async loginClient(
    email: string,
    password: string,
    rememberMe = false
  ): Promise<{ success: boolean; token: string; client: ExternalClient; rememberMe?: boolean; sessionExpiresAt?: string }> {
    const res = await request<any>('/api/clients/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, rememberMe }),
    });
    setStoredToken(res.token, rememberMe);
    return res;
  },

  async getClientMe(): Promise<{
    client: ExternalClient;
    fundingAccount: ClientFundingAccount;
    reconciliation: ClientFundingReconciliation | null;
  }> {
    return request('/api/clients/me');
  },

  async updateClientProfile(data: {
    contactPerson?: string;
    phoneNumber?: string;
    country?: string;
    businessDescription?: string;
  }): Promise<{ success: boolean; client: ExternalClient }> {
    return request('/api/clients/me', {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async getClientFunding(): Promise<{
    client: ExternalClient;
    fundingAccount: ClientFundingAccount;
    deposits: ClientDeposit[];
    transactions: ClientFundingTransaction[];
    reconciliation: ClientFundingReconciliation;
  }> {
    return request('/api/clients/me/funding');
  },

  async initiateClientDeposit(
    amount: number,
    currency: 'USD' = 'USD',
    idempotencyKey?: string
  ): Promise<{
    success: boolean;
    idempotentReplay?: boolean;
    alreadyProcessed?: boolean;
    depositId: string;
    transactionReference: string;
    orderTrackingId: string;
    amount: number;
    currency: string;
    status: string;
    redirectUrl: string | null;
    isSimulated?: boolean;
  }> {
    return request('/api/clients/me/deposits/initiate', {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify({ amount, currency, ...(idempotencyKey ? { idempotencyKey } : {}) }),
    });
  },

  async verifyClientDepositStatus(orderTrackingId: string): Promise<any> {
    return request(`/api/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(orderTrackingId)}`);
  },

  // Admin External Client Governance & Funding Audit
  async getAdminClients(): Promise<{ clients: ExternalClient[] }> {
    return request('/api/admin/clients');
  },

  async getAdminClientDetail(id: string): Promise<{
    client: ExternalClient;
    fundingAccount: ClientFundingAccount;
    deposits: ClientDeposit[];
    transactions: ClientFundingTransaction[];
    reconciliation: ClientFundingReconciliation;
  }> {
    return request(`/api/admin/clients/${encodeURIComponent(id)}`);
  },

  async updateClientVerification(
    id: string,
    action: 'APPROVE' | 'REJECT' | 'SUSPEND' | 'REACTIVATE',
    notes?: string
  ): Promise<{ success: boolean; client: ExternalClient; message: string }> {
    return request(`/api/admin/clients/${encodeURIComponent(id)}/verification`, {
      method: 'PATCH',
      body: JSON.stringify({ action, notes }),
    });
  },

  async getAdminClientFundingOverview(): Promise<{
    summary: {
      clientAccountsCount: number;
      totalVerifiedDepositsRwf: number;
      totalAvailableBalanceRwf: number;
      totalReservedBudgetRwf: number;
      totalSpentBudgetRwf: number;
      totalRefundedFundsRwf: number;
      discrepancyCount: number;
    };
    discrepancies: ClientFundingReconciliation[];
    recentDeposits: ClientDeposit[];
    recentTransactions: ClientFundingTransaction[];
  }> {
    return request('/api/admin/clients/funding/overview');
  },

  async adjustClientFunding(
    clientId: string,
    amount: number,
    reason: string
  ): Promise<{ success: boolean; transaction: ClientFundingTransaction; fundingAccount: ClientFundingAccount }> {
    return request(`/api/admin/clients/${encodeURIComponent(clientId)}/funding/adjust`, {
      method: 'POST',
      body: JSON.stringify({ amount, reason }),
    });
  },

  // External Client Task Creation & Budget Allocation (Phase 2)
  async calculateClientTaskBudget(
    rewardAmount: number,
    maxAssignments: number
  ): Promise<{
    rewardAmount: number;
    maxAssignments: number;
    totalBudget: number;
    currency: string;
    availableBalance: number;
    hasSufficientBalance: boolean;
    shortfall: number;
  }> {
    return request('/api/clients/me/tasks/calculate-budget', {
      method: 'POST',
      body: JSON.stringify({ rewardAmount, maxAssignments }),
    });
  },

  async getClientTasks(status?: string): Promise<{
    tasks: ClientTask[];
    summary: ClientTasksSummary;
    fundingAccount: ClientFundingAccount;
  }> {
    const q = status && status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/clients/me/tasks${q}`);
  },

  async getClientTaskDetail(taskId: string): Promise<{
    task: ClientTask;
    events: TaskApprovalEvent[];
  }> {
    return request(`/api/clients/me/tasks/${encodeURIComponent(taskId)}`);
  },

  async createClientTask(data: {
    categoryId: string;
    title: string;
    description: string;
    instructions: string;
    requiredQualifications?: string;
    countryEligibility?: string;
    rewardAmount: number;
    maxAssignments: number;
    estimatedMinutes?: number;
    deadlineHours?: number;
    submissionDeadline?: string | null;
    evidenceRequirements: string;
    attachments?: TaskAttachment[];
  }): Promise<{ success: boolean; task: ClientTask; events: TaskApprovalEvent[]; message: string }> {
    return request('/api/clients/me/tasks', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async updateClientTask(
    taskId: string,
    data: Partial<{
      categoryId: string;
      title: string;
      description: string;
      instructions: string;
      requiredQualifications?: string;
      countryEligibility?: string;
      rewardAmount: number;
      maxAssignments: number;
      estimatedMinutes?: number;
      deadlineHours?: number;
      submissionDeadline?: string | null;
      evidenceRequirements: string;
      attachments?: TaskAttachment[];
    }>
  ): Promise<{ success: boolean; task: ClientTask; events: TaskApprovalEvent[]; message: string }> {
    return request(`/api/clients/me/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async allocateClientTaskBudget(
    taskId: string,
    idempotencyKey?: string
  ): Promise<{ success: boolean; task: ClientTask; events: TaskApprovalEvent[]; idempotentReplay: boolean; message: string }> {
    return request(`/api/clients/me/tasks/${encodeURIComponent(taskId)}/allocate-funding`, {
      method: 'POST',
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      body: JSON.stringify(idempotencyKey ? { idempotencyKey } : {}),
    });
  },

  async submitClientTask(
    taskId: string,
    options?: { autoReserve?: boolean; idempotencyKey?: string }
  ): Promise<{ success: boolean; task: ClientTask; events: TaskApprovalEvent[]; message: string }> {
    return request(`/api/clients/me/tasks/${encodeURIComponent(taskId)}/submit`, {
      method: 'POST',
      headers: options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : undefined,
      body: JSON.stringify(options || {}),
    });
  },

  async cancelClientTask(
    taskId: string,
    reason?: string
  ): Promise<{ success: boolean; task: ClientTask; events: TaskApprovalEvent[]; releasedAmount: number; message: string }> {
    return request(`/api/clients/me/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // Admin Client Task Approval Centre (Phase 2)
  async getAdminClientTasks(status?: string): Promise<{
    tasks: ClientTask[];
    stats: AdminClientTaskStats;
  }> {
    const q = status && status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/admin/client-tasks${q}`);
  },

  async getAdminClientTaskDetail(taskId: string): Promise<{
    task: ClientTask;
    events: TaskApprovalEvent[];
    fundingTransactions: ClientFundingTransaction[];
  }> {
    return request(`/api/admin/client-tasks/${encodeURIComponent(taskId)}`);
  },

  async decideAdminClientTask(
    taskId: string,
    data: {
      action: 'APPROVE' | 'PUBLISH' | 'REJECT' | 'REQUEST_CHANGES' | 'SUSPEND' | 'REACTIVATE' | 'CANCEL';
      notes?: string;
      reason?: string;
      publishImmediately?: boolean;
    }
  ): Promise<{
    success: boolean;
    task: ClientTask;
    events: TaskApprovalEvent[];
    releasedAmount?: number;
    message: string;
  }> {
    return request(`/api/admin/client-tasks/${encodeURIComponent(taskId)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Referral Programme (Phase 3 — One-Level Marketing Budget)
  async validateReferralCode(code: string): Promise<{
    valid: boolean;
    referralCode?: string;
    referrerType?: 'MEMBER' | 'CLIENT';
    referrerDisplayName?: string;
    currency?: string;
    programmeActive?: boolean;
    minQualifyingTaskRewardUsdCents?: number;
    minQualifyingTasks?: number;
    reason?: string;
  }> {
    return request(`/api/referrals/validate/${encodeURIComponent(code)}`);
  },

  async getMyReferrals(): Promise<ReferralMeResponse> {
    return request('/api/referrals/me');
  },

  async getAdminReferralsOverview(status?: string, referredType?: string): Promise<any> {
    const params = new URLSearchParams();
    if (status && status !== 'ALL') params.set('status', status);
    if (referredType && referredType !== 'ALL') params.set('referredType', referredType);
    const qs = params.toString();
    return request(`/api/admin/referrals/overview${qs ? `?${qs}` : ''}`);
  },

  async updateReferralCampaign(data: {
    isActive: boolean;
    bonusAmountUsdCents: number;
    minQualifyingTaskRewardUsdCents: number;
    minQualifyingTasks: number;
    maxTotalBonuses?: number | null;
    maxBonusesPerReferrer?: number | null;
    requireVerifiedReferrer?: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
    reason: string;
  }): Promise<any> {
    return request('/api/admin/referrals/campaign', {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async allocateReferralBudget(data: {
    action: 'ALLOCATE' | 'RECLAIM';
    amountUsdCents: number;
    reason: string;
    idempotencyKey?: string;
  }): Promise<any> {
    return request('/api/admin/referrals/budget/allocate', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async decideAdminReferral(
    referralId: string,
    data: {
      action: 'APPROVE' | 'PAY' | 'REJECT' | 'CLEAR_FLAG';
      notes?: string;
      payoutReference?: string;
      paymentMethod?: string;
      paymentDate?: string;
      paymentConfirmed?: boolean;
    }
  ): Promise<any> {
    return request(`/api/admin/referrals/${encodeURIComponent(referralId)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getReversalPendingCommissions(): Promise<any> {
    return request('/api/admin/referrals/purchase-commissions/reversal-pending');
  },

  async resolveReversalPendingCommission(
    commissionId: string,
    data: {
      action: 'COLLECT_DEBIT' | 'APPROVE_DUAL_REVERSAL' | 'REJECT_DUAL_REVERSAL' | 'RECHECK';
      notes?: string;
    }
  ): Promise<any> {
    return request(`/api/admin/referrals/purchase-commissions/${encodeURIComponent(commissionId)}/resolve-reversal`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Admin Wallet & Financial Control System
  async getAdminWalletsOverview(): Promise<{
    overview: {
      primaryCurrency?: string;
      totalWallets: number;
      totalAvailableRwf: number;
      totalPromotionalRwf: number;
      totalPendingRwf: number;
      totalApprovedRwf: number;
      totalReservedRwf: number;
      totalPaidRwf: number;
      byCurrency?: Array<{
        currency: string;
        walletCount: number;
        totalAvailable: number;
        totalPromotional: number;
        totalPending: number;
        totalApproved: number;
        totalReserved: number;
        totalPaid: number;
      }>;
      currencySegregated?: boolean;
      frozenWalletsCount: number;
      pendingAdjustmentsCount: number;
      pendingWithdrawalsCount: number;
      reconciliationWithdrawalsCount?: number;
      dualApprovalThresholdRwf: number;
      dualApprovalThresholdUsdCents?: number;
      creditApprovalMode?: 'SINGLE' | 'DUAL';
      minimumWithdrawalUsdCents?: number;
      minimumWithdrawalCdf?: number;
      minimumWithdrawalRwf?: number;
      reversalRequiresDualApproval: boolean;
      withdrawalRequiresDualControl?: boolean;
      payoutCapability?: any;
    };
    recentAdjustments: WalletAdjustmentRequest[];
    recentFreezeEvents: WalletFreezeEvent[];
  }> {
    return request('/api/admin/wallets/overview');
  },

  async searchAdminWallets(params?: { q?: string; status?: string }): Promise<{ wallets: AdminWalletSearchResult[] }> {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.status && params.status !== 'ALL') sp.set('status', params.status);
    const qs = sp.toString();
    return request(`/api/admin/wallets/search${qs ? `?${qs}` : ''}`);
  },

  async getAdminWalletDetail(userIdOrWalletId: string): Promise<{
    member: {
      id: string;
      email: string;
      firstName?: string;
      lastName?: string;
      phoneNumber?: string | null;
      payoutPhone?: string | null;
      city?: string;
      userStatus: string;
      kycStatus?: string;
    };
    wallet: Wallet;
    summary: WalletBalanceSummary | null;
    transactions: WalletTransaction[];
    freezeHistory: WalletFreezeEvent[];
    adjustmentRequests: WalletAdjustmentRequest[];
    withdrawalRequests: WalletWithdrawalRequest[];
    depositRequests?: WalletDepositRequest[];
    reconciliation: any;
  }> {
    return request(`/api/admin/wallets/${encodeURIComponent(userIdOrWalletId)}`);
  },

  async adminTopUpWallet(
    userId: string,
    data: {
      amount: number;
      classification: 'PROMO_CREDIT' | 'REFUND' | 'PAYMENT_CORRECTION' | 'VERIFIED_EXTERNAL_FUNDING' | 'OTHER_AUTHORIZED_CREDIT';
      reason: string;
      externalReference?: string;
      idempotencyKey?: string;
    }
  ): Promise<any> {
    return request(`/api/admin/wallets/${encodeURIComponent(userId)}/topup`, {
      method: 'POST',
      headers: data.idempotencyKey ? { 'Idempotency-Key': data.idempotencyKey } : undefined,
      body: JSON.stringify(data),
    });
  },

  async adminDebitWallet(
    userId: string,
    data: {
      amount: number;
      adjustmentType: 'MANUAL_DEBIT' | 'CORRECTION_DEBIT' | 'PROMOTIONAL_DEBIT';
      reason: string;
      externalReference?: string;
      idempotencyKey?: string;
    }
  ): Promise<any> {
    return request(`/api/admin/wallets/${encodeURIComponent(userId)}/debit`, {
      method: 'POST',
      headers: data.idempotencyKey ? { 'Idempotency-Key': data.idempotencyKey } : undefined,
      body: JSON.stringify(data),
    });
  },

  async adminReverseWalletTransaction(
    userId: string,
    data: { transactionId: string; reason: string }
  ): Promise<any> {
    return request(`/api/admin/wallets/${encodeURIComponent(userId)}/reverse`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminFreezeWallet(userId: string, reason: string): Promise<{ success: boolean; wallet: Wallet; message: string }> {
    return request(`/api/admin/wallets/${encodeURIComponent(userId)}/freeze`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async adminUnfreezeWallet(userId: string, reason: string): Promise<{ success: boolean; wallet: Wallet; message: string }> {
    return request(`/api/admin/wallets/${encodeURIComponent(userId)}/unfreeze`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async getAdminWalletAdjustments(status?: string): Promise<{ requests: WalletAdjustmentRequest[] }> {
    const qs = status && status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/admin/wallets/adjustments${qs}`);
  },

  async decideAdminWalletAdjustment(
    requestId: string,
    data: { decision: 'APPROVE' | 'REJECT'; notes?: string }
  ): Promise<any> {
    return request(`/api/admin/wallets/adjustments/${encodeURIComponent(requestId)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getWalletCreditApprovalMode(): Promise<{
    settingKey: 'WALLET_CREDIT_APPROVAL_MODE';
    mode: 'SINGLE' | 'DUAL';
    defaultMode: 'DUAL';
    appliesTo: 'MANUAL_CREDIT';
    dualApprovalThresholdUsdCents: number;
    reversalRequiresDualApproval: boolean;
    updatedBy: string | null;
    updatedAt: string | null;
  }> {
    return request('/api/admin/wallets/settings/credit-approval-mode');
  },

  async updateWalletCreditApprovalMode(data: {
    mode: 'SINGLE' | 'DUAL';
    reason?: string;
  }): Promise<{
    success: boolean;
    settingKey: 'WALLET_CREDIT_APPROVAL_MODE';
    previousMode: 'SINGLE' | 'DUAL';
    mode: 'SINGLE' | 'DUAL';
    defaultMode: 'DUAL';
    appliesTo: 'MANUAL_CREDIT';
    dualApprovalThresholdUsdCents: number;
    reversalRequiresDualApproval: boolean;
    updatedBy: string;
    updatedAt: string;
    message: string;
  }> {
    return request('/api/admin/wallets/settings/credit-approval-mode', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  async getAdminWalletWithdrawals(status?: string): Promise<{ withdrawals: WalletWithdrawalRequest[]; payoutCapability?: any }> {
    const qs = status && status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/admin/wallets/withdrawals${qs}`);
  },

  async getAdminWalletWithdrawalEvents(id: string): Promise<{ withdrawal: WalletWithdrawalRequest; events: any[] }> {
    return request(`/api/admin/wallets/withdrawals/${encodeURIComponent(id)}/events`);
  },

  async decideAdminWalletWithdrawal(
    id: string,
    data: {
      action:
        | 'APPROVE'
        | 'REJECT'
        | 'START_PROCESSING'
        | 'FLAG_RECONCILIATION'
        | 'CONFIRM_SETTLEMENT'
        | 'MARK_FAILED'
        | 'REVERSE_PAYOUT'
        | 'SUBMIT_PAYOUT_REVERSAL'
        | 'VERIFY_PAYOUT_REVERSAL'
        | 'APPROVE_PAYOUT_REVERSAL'
        | 'FLAG_REVERSAL_RECONCILIATION'
        | 'REJECT_PAYOUT_REVERSAL'
        | 'RESOLVE_REVERSAL_KEEP_COMPLETED';
      notes?: string;
      payoutChannel?: string;
      externalReference?: string;
      evidenceReference?: string;
      reversalReference?: string;
      reversalExternalReference?: string;
      reversalEvidenceReference?: string;
      evidenceVerificationSource?: 'MANUALLY_VERIFIED_EVIDENCE';
      evidenceBase64?: string;
      evidenceFileName?: string;
      evidenceMimeType?: string;
      reversalEvidenceBase64?: string;
      reversalEvidenceFileName?: string;
      reversalEvidenceMimeType?: string;
    }
  ): Promise<any> {
    return request(`/api/admin/wallets/withdrawals/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async fetchWithdrawalReversalEvidenceObjectUrl(
    withdrawalId: string
  ): Promise<{ objectUrl: string; mimeType: string }> {
    const endpoint = `/api/admin/wallets/withdrawals/${encodeURIComponent(withdrawalId)}/reversal-evidence`;
    const token = getStoredToken();
    const headers = new Headers();
    headers.set('X-Aurum-Lang', activeClientLanguage);
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await fetch(endpoint, { headers, credentials: 'same-origin' });
    if (!response.ok) {
      let errorMsg = `Failed to load reversal evidence (${response.status})`;
      try {
        const errJson = await response.json();
        if (errJson.error) errorMsg = errJson.error;
      } catch {
        // ignore
      }
      throw new Error(errorMsg);
    }
    const blob = await response.blob();
    return {
      objectUrl: URL.createObjectURL(blob),
      mimeType: response.headers.get('Content-Type') || blob.type || 'application/octet-stream',
    };
  },

  async getAdminWalletDeposits(status?: string): Promise<{ deposits: WalletDepositRequest[] }> {
    const qs = status && status !== 'ALL' ? `?status=${encodeURIComponent(status)}` : '';
    return request(`/api/admin/wallets/deposits${qs}`);
  },

  async decideAdminWalletDeposit(
    id: string,
    data: { decision: 'APPROVE' | 'REJECT'; reason: string }
  ): Promise<{
    success: boolean;
    decision: 'APPROVE' | 'REJECT';
    deposit: WalletDepositRequest;
    transaction: WalletTransaction | null;
    wallet: Wallet;
    message: string;
  }> {
    return request(`/api/admin/wallets/deposits/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getAdminTreasuryReconciliation(): Promise<TreasuryReconciliationReport> {
    return request('/api/admin/wallets/treasury-reconciliation');
  },

  async getAdminWalletLedger(params?: {
    page?: number;
    pageSize?: number;
    q?: string;
    userId?: string;
    category?: string;
    direction?: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
    minAmount?: string;
    maxAmount?: string;
  }): Promise<{
    entries: WalletTransaction[];
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
  }> {
    const sp = new URLSearchParams();
    if (params?.page) sp.set('page', String(params.page));
    if (params?.pageSize) sp.set('pageSize', String(params.pageSize));
    if (params?.q) sp.set('q', params.q);
    if (params?.userId) sp.set('userId', params.userId);
    if (params?.category && params.category !== 'ALL') sp.set('category', params.category);
    if (params?.direction && params.direction !== 'ALL') sp.set('direction', params.direction);
    if (params?.status && params.status !== 'ALL') sp.set('status', params.status);
    if (params?.fromDate) sp.set('fromDate', params.fromDate);
    if (params?.toDate) sp.set('toDate', params.toDate);
    if (params?.minAmount) sp.set('minAmount', params.minAmount);
    if (params?.maxAmount) sp.set('maxAmount', params.maxAmount);
    const qs = sp.toString();
    return request(`/api/admin/wallets/ledger${qs ? `?${qs}` : ''}`);
  },

  async exportAdminWalletLedgerCsv(params?: {
    fromDate?: string;
    toDate?: string;
    category?: string;
  }): Promise<void> {
    const sp = new URLSearchParams();
    if (params?.fromDate) sp.set('fromDate', params.fromDate);
    if (params?.toDate) sp.set('toDate', params.toDate);
    if (params?.category && params.category !== 'ALL') sp.set('category', params.category);
    const qs = sp.toString();
    return downloadFile(
      `/api/admin/wallets/ledger/export${qs ? `?${qs}` : ''}`,
      `AURUM_Financial_Ledger_${new Date().toISOString().slice(0, 10)}.csv`
    );
  },

  async getAdminWalletReconciliation(): Promise<{
    generatedAt: string;
    totalWalletsChecked: number;
    balancedCount: number;
    discrepancyCount: number;
    isSystemBalanced: boolean;
    systemTotals: {
      totalAvailableRwf: number;
      totalPromotionalRwf: number;
      totalReservedRwf: number;
      totalPaidRwf: number;
    };
    wallets: any[];
  }> {
    return request('/api/admin/wallets/reconciliation');
  },

  // AURUM Intelligence Financial Analytics Endpoints
  async getAdminAnalyticsOverview(params?: Partial<AnalyticsRangeParams>): Promise<AdminAnalyticsOverviewResponse> {
    const sp = new URLSearchParams();
    sp.set('range', params?.range || '30d');
    if (params?.range === 'custom' && params?.startDate && params?.endDate) {
      sp.set('startDate', params.startDate);
      sp.set('endDate', params.endDate);
    }
    return request(`/api/admin/analytics/overview?${sp.toString()}`);
  },

  async getMemberAnalytics(params?: Partial<AnalyticsRangeParams>): Promise<MemberAnalyticsResponse> {
    const sp = new URLSearchParams();
    sp.set('range', params?.range || '30d');
    if (params?.range === 'custom' && params?.startDate && params?.endDate) {
      sp.set('startDate', params.startDate);
      sp.set('endDate', params.endDate);
    }
    return request(`/api/member/analytics?${sp.toString()}`);
  },

  async getClientAnalytics(params?: Partial<AnalyticsRangeParams>): Promise<ClientAnalyticsResponse> {
    const sp = new URLSearchParams();
    sp.set('range', params?.range || '30d');
    if (params?.range === 'custom' && params?.startDate && params?.endDate) {
      sp.set('startDate', params.startDate);
      sp.set('endDate', params.endDate);
    }
    return request(`/api/client/analytics?${sp.toString()}`);
  },

  // Company Funding Allocation & Authorization Workflow
  async getAdminCompanyFunds(params?: { status?: string; q?: string }): Promise<{
    allocations: CompanyFundingAllocation[];
    summary: CompanyFundingSummary;
  }> {
    const sp = new URLSearchParams();
    if (params?.status && params.status !== 'ALL') sp.set('status', params.status);
    if (params?.q && params.q.trim()) sp.set('q', params.q.trim());
    const qs = sp.toString();
    return request(`/api/admin/company-funds${qs ? `?${qs}` : ''}`);
  },

  async getAdminCompanyFundDetail(fundId: string): Promise<{
    allocation: CompanyFundingAllocation;
    transactions: CompanyFundTransaction[];
    events: CompanyFundEvent[];
    linkedTasks: AdminCompanyTask[];
    reconciliation: CompanyFundReconciliation;
  }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}`);
  },

  async createAdminCompanyFund(data: {
    sourceName: string;
    allocatedAmount: number;
    currency?: string;
    fundingPurpose: string;
    contractReference: string;
    actualFundingDate: string;
    evidenceReference?: string;
    evidenceNotes?: string;
    notes?: string;
    submitImmediately?: boolean;
  }): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request('/api/admin/company-funds', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async updateAdminCompanyFundDraft(
    fundId: string,
    data: Partial<{
      sourceName: string;
      fundingPurpose: string;
      contractReference: string;
      actualFundingDate: string;
      evidenceReference: string;
      evidenceNotes: string;
      notes: string;
    }>
  ): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async submitAdminCompanyFund(
    fundId: string,
    data?: { evidenceReference?: string; evidenceNotes?: string; actualFundingDate?: string }
  ): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}/submit`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    });
  },

  async verifyAdminCompanyFund(
    fundId: string,
    data: { decision: 'VERIFY' | 'REJECT'; notes?: string; rejectionReason?: string }
  ): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}/verify`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async approveAdminCompanyFund(
    fundId: string,
    data: { decision: 'APPROVE' | 'REJECT'; notes?: string; rejectionReason?: string }
  ): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}/approve`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async updateAdminCompanyFundStatus(
    fundId: string,
    data: { action: 'SUSPEND' | 'REACTIVATE' | 'CLOSE'; reason: string }
  ): Promise<{ success: boolean; allocation: CompanyFundingAllocation; message: string }> {
    return request(`/api/admin/company-funds/${encodeURIComponent(fundId)}/status`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async getAdminCompanyTasks(): Promise<{ tasks: AdminCompanyTask[] }> {
    return request('/api/admin/tasks');
  },

  async cancelAdminCompanyTask(
    taskId: string,
    reason: string
  ): Promise<{ success: boolean; taskId: string; releasedAmount: number; message: string }> {
    return request(`/api/admin/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  // Kinshasa Business Directory & Prospective Clients
  async getDirectoryCategories(): Promise<{ categories: DirectoryCategoryMeta[] }> {
    return request('/api/directory/categories');
  },

  async getDirectoryBusinesses(params?: {
    category?: string;
    recordType?: string;
    commune?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<BusinessDirectoryQueryResponse> {
    const sp = new URLSearchParams();
    if (params?.category && params.category !== 'ALL') sp.set('category', params.category);
    if (params?.recordType && params.recordType !== 'ALL') sp.set('recordType', params.recordType);
    if (params?.commune && params.commune !== 'ALL') sp.set('commune', params.commune);
    if (params?.search && params.search.trim()) sp.set('search', params.search.trim());
    if (params?.page) sp.set('page', String(params.page));
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return request(`/api/directory/businesses${qs ? `?${qs}` : ''}`);
  },

  async adminGetDirectoryBusinesses(params?: {
    category?: string;
    recordType?: string;
    verificationStatus?: string;
    commune?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<BusinessDirectoryQueryResponse> {
    const sp = new URLSearchParams();
    if (params?.category && params.category !== 'ALL') sp.set('category', params.category);
    if (params?.recordType && params.recordType !== 'ALL') sp.set('recordType', params.recordType);
    if (params?.verificationStatus && params.verificationStatus !== 'ALL') sp.set('verificationStatus', params.verificationStatus);
    if (params?.commune && params.commune !== 'ALL') sp.set('commune', params.commune);
    if (params?.search && params.search.trim()) sp.set('search', params.search.trim());
    if (params?.page) sp.set('page', String(params.page));
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return request(`/api/admin/directory/businesses${qs ? `?${qs}` : ''}`);
  },

  async adminCreateDirectoryBusiness(data: {
    businessName: string;
    categoryCode: string;
    recordType: string;
    locationCommune?: string;
    publicAddress?: string;
    websiteUrl?: string;
    publicPhone?: string;
    publicEmail?: string;
    description?: string;
    sourceUrl?: string;
    evidenceType?: string;
    verificationNotes?: string;
    nextReviewAt?: string;
    notes?: string;
  }): Promise<{ success: boolean; business: BusinessDirectoryEntry }> {
    return request('/api/admin/directory/businesses', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminUpdateDirectoryBusiness(
    id: string,
    data: Partial<{
      businessName: string;
      categoryCode: string;
      locationCommune: string;
      publicAddress: string;
      websiteUrl: string;
      publicPhone: string;
      publicEmail: string;
      description: string;
      sourceUrl: string;
      evidenceType: string;
      verificationNotes: string;
      nextReviewAt: string;
      notes: string;
    }>
  ): Promise<{ success: boolean; business: BusinessDirectoryEntry }> {
    return request(`/api/admin/directory/businesses/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminDecideDirectoryBusiness(
    id: string,
    data: {
      decision: 'VERIFY' | 'REJECT' | 'ARCHIVE' | 'REOPEN';
      notes?: string;
      verificationNotes?: string;
      sourceUrl?: string;
      evidenceType?: string;
      targetRecordType?: 'VERIFIED_PUBLIC_INSTITUTION' | 'VERIFIED_PUBLIC_BUSINESS';
      nextReviewAt?: string;
    }
  ): Promise<{ success: boolean; business: BusinessDirectoryEntry }> {
    return request(`/api/admin/directory/businesses/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminImportDirectoryCsv(
    csvContent: string,
    sourceLabel?: string
  ): Promise<{
    success: boolean;
    batchId: string;
    sourceLabel: string;
    totalRows: number;
    queuedRows: number;
    rejectedRows: number;
    duplicateRows: number;
    queuedIds: string[];
    rowErrors: Array<{ line: number; businessName: string; reason: string }>;
  }> {
    return request('/api/admin/directory/import-csv', {
      method: 'POST',
      body: JSON.stringify({ csvContent, sourceLabel }),
    });
  },

  async adminGetDirectoryImportBatches(): Promise<{ batches: DirectoryImportBatch[] }> {
    return request('/api/admin/directory/import-batches');
  },

  // ==================== DATABASE-DRIVEN RBAC & GOVERNANCE ====================

  async adminGetRbacRoles(): Promise<{ roles: RbacRole[] }> {
    return request('/api/admin/rbac/roles');
  },

  async adminCreateRbacRole(data: {
    roleCode: string;
    roleName: string;
    description?: string;
    permissionIds?: string[];
    reason?: string;
  }): Promise<{ success: boolean; role: RbacRole }> {
    return request('/api/admin/rbac/roles', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminUpdateRbacRole(
    id: string,
    data: { roleName?: string; description?: string; reason?: string }
  ): Promise<{ success: boolean }> {
    return request(`/api/admin/rbac/roles/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminToggleRbacRoleStatus(
    id: string,
    data: { isActive: boolean; reason?: string }
  ): Promise<{ success: boolean; roleId: string; isActive: boolean }> {
    return request(`/api/admin/rbac/roles/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminGetRbacPermissions(): Promise<{
    permissions: RbacPermission[];
    groupedByModule: Record<string, RbacPermission[]>;
  }> {
    return request('/api/admin/rbac/permissions');
  },

  async adminUpdateRolePermissions(
    roleId: string,
    data: { permissionCodes: string[]; reason?: string }
  ): Promise<{ success: boolean; roleId: string; permissionCodes: string[] }> {
    return request(`/api/admin/rbac/roles/${encodeURIComponent(roleId)}/permissions`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  async adminGetRbacDelegationOptions(): Promise<RbacDelegationOptions> {
    return request('/api/admin/rbac/delegation-options');
  },

  async adminGetRbacUsers(params?: {
    search?: string;
    staffOnly?: boolean;
    accountType?: string;
    status?: string;
    departmentId?: string;
    roleId?: string;
    page?: number;
    pageSize?: number;
  }): Promise<RbacUsersListResponse> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.staffOnly) qs.set('staffOnly', 'true');
    if (params?.accountType && params.accountType !== 'ALL') qs.set('accountType', params.accountType);
    if (params?.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params?.departmentId && params.departmentId !== 'ALL') qs.set('departmentId', params.departmentId);
    if (params?.roleId && params.roleId !== 'ALL') qs.set('roleId', params.roleId);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/admin/rbac/users${suffix}`);
  },

  async adminCreateStaffUser(data: {
    email: string;
    phoneNumber: string;
    creationMode?: 'PASSWORD' | 'INVITE';
    password?: string;
    firstName: string;
    lastName: string;
    accountType?: AccountType;
    roleIds: string[];
    departmentId?: string | null;
    status?: 'ACTIVE' | 'SUSPENDED';
    countryCode?: string;
    city?: string;
    preferredLanguage?: SupportedLanguage;
    businessName?: string;
    clientType?: 'BUSINESS' | 'INDIVIDUAL';
    country?: string;
    businessDescription?: string;
    verifyClient?: boolean;
    reason?: string;
  }): Promise<{
    success: boolean;
    inviteIssued?: boolean;
    inviteExpiresAt?: string | null;
    user: {
      id: string;
      email: string;
      phoneNumber?: string;
      firstName?: string;
      lastName?: string;
      fullName: string;
      accountType?: AccountType;
      roleIds: string[];
      departmentId?: string | null;
      status: string;
      clientId?: string | null;
    };
  }> {
    return request('/api/admin/rbac/users', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminUpdateRbacUser(
    userId: string,
    data: {
      firstName?: string;
      lastName?: string;
      phoneNumber?: string;
      city?: string;
      countryCode?: string;
      preferredLanguage?: SupportedLanguage;
      reason?: string;
    }
  ): Promise<{ success: boolean; user: any }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminUpdateRbacUserStatus(
    userId: string,
    data: { status: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED'; reason: string }
  ): Promise<{ success: boolean; userId: string; status: string; sessionsRevoked: boolean }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/status`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminInitiatePasswordReset(
    userId: string,
    reason: string
  ): Promise<{
    success: boolean;
    userId: string;
    email: string;
    expiresAt: string;
    mailTransportConfigured: boolean;
  }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/initiate-password-reset`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  async adminGetRbacUserHistory(userId: string): Promise<{ history: RbacUserHistoryEntry[] }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/history`);
  },

  async adminGetUserRbacAccess(userId: string): Promise<RbacUserAccessDetail> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/access`);
  },

  async adminAssignUserRole(
    userId: string,
    data: { roleId: string; reason: string; expiresAt?: string | null }
  ): Promise<{ success: boolean; userId: string; roleId: string; expiresAt: string | null }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/roles`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminRevokeUserRole(
    userId: string,
    roleId: string,
    reason?: string
  ): Promise<{ success: boolean; userId: string; roleId: string }> {
    const q = reason ? `?reason=${encodeURIComponent(reason)}` : '';
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}${q}`, {
      method: 'DELETE',
      body: JSON.stringify({ reason }),
    });
  },

  async adminSetUserPermissionOverride(
    userId: string,
    data: { permissionCode: string; effect: 'ALLOW' | 'DENY'; reason: string; expiresAt?: string | null }
  ): Promise<{ success: boolean; override: any }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/permissions`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminRemoveUserPermissionOverride(
    userId: string,
    permissionKey: string,
    reason?: string
  ): Promise<{ success: boolean; userId: string; permissionCode: string }> {
    const q = reason ? `?reason=${encodeURIComponent(reason)}` : '';
    return request(
      `/api/admin/rbac/users/${encodeURIComponent(userId)}/permissions/${encodeURIComponent(permissionKey)}${q}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ reason }),
      }
    );
  },

  async adminGetRbacAuditLogs(params?: {
    limit?: number;
    module?: string;
    targetUserId?: string;
  }): Promise<{ logs: AdminRbacAuditLog[] }> {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.module) qs.set('module', params.module);
    if (params?.targetUserId) qs.set('targetUserId', params.targetUserId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/admin/rbac/audit-logs${suffix}`);
  },

  async adminGetDepartments(): Promise<{ departments: RbacDepartment[] }> {
    return request('/api/admin/rbac/departments');
  },

  async adminCreateDepartment(data: {
    code: string;
    name: string;
    nameFr?: string;
    nameEn?: string;
    nameLn?: string;
    description?: string;
    descriptionFr?: string;
    descriptionEn?: string;
    managerUserId?: string | null;
    reason?: string;
  }): Promise<{ success: boolean; department: RbacDepartment }> {
    return request('/api/admin/rbac/departments', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminUpdateDepartment(
    id: string,
    data: {
      name?: string;
      nameFr?: string;
      nameEn?: string;
      nameLn?: string;
      description?: string;
      descriptionFr?: string;
      descriptionEn?: string;
      managerUserId?: string | null;
      isActive?: boolean;
      reason?: string;
    }
  ): Promise<{ success: boolean; department: RbacDepartment }> {
    return request(`/api/admin/rbac/departments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  async adminGetDepartmentMembers(id: string): Promise<{
    department: RbacDepartment;
    members: RbacDepartmentMember[];
  }> {
    return request(`/api/admin/rbac/departments/${encodeURIComponent(id)}/members`);
  },

  async adminAssignUserDepartment(
    userId: string,
    data: { departmentId: string | null; supervisorUserId?: string | null; reason: string }
  ): Promise<{ success: boolean; userId: string; departmentId: string | null; supervisorUserId: string | null }> {
    return request(`/api/admin/rbac/users/${encodeURIComponent(userId)}/department`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  async adminGetDepartmentHistory(params?: {
    userId?: string;
    departmentId?: string;
    limit?: number;
  }): Promise<{ history: RbacDepartmentHistoryEntry[] }> {
    const qs = new URLSearchParams();
    if (params?.userId) qs.set('userId', params.userId);
    if (params?.departmentId) qs.set('departmentId', params.departmentId);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/admin/rbac/departments/history${suffix}`);
  },

  async getAdminStagingFixtures(): Promise<StagingFixturesReport> {
    return request('/api/admin/staging/fixtures');
  },
};



