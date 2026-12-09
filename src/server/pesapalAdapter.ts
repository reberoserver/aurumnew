/**
 * AURUM — Pesapal v3 USD Payment Adapter
 *
 * Implements Pesapal 3.0 API Specification exclusively in USD:
 * - Authentication: OAuth 2.0 Client Credentials flow (`POST /api/Auth/RequestToken`)
 * - IPN Registration: Registers Instant Payment Notification URL (`POST /api/URLSetup/RegisterIPN`)
 * - Order Submission: `POST /api/Transactions/SubmitOrderRequest` (converts integer USD cents -> decimal USD)
 * - Transaction Status Inquiry: `GET /api/Transactions/GetTransactionStatus?orderTrackingId={id}`
 * - Order Cancellation: `POST /api/Transactions/CancelOrder`
 *
 * Three Explicit Environments:
 *   1. TEST: Isolated test harness simulator for automated tests.
 *   2. SANDBOX: Pesapal developer sandbox (`https://cybqa.pesapal.com/pesapalv3`) — never claimed live.
 *   3. PRODUCTION: Live Pesapal v3 endpoint (`https://pay.pesapal.com/v3`) — requires explicit
 *      `PESAPAL_LIVE_USD_VERIFIED=true` after live USD transaction & settlement verification.
 */

import crypto from 'node:crypto';
import { MARKET_CONFIG } from '../config/market.ts';
import { getFailClosedSecurityFlags } from './runtimeConfig.ts';

export type PesapalEnvironment = 'TEST' | 'SANDBOX' | 'PRODUCTION';

export type PesapalOperationalStatus =
  | 'TEMPORARILY_UNAVAILABLE'
  | 'VERIFIED_LIVE'
  | 'PENDING_LIVE_USD_VERIFICATION'
  | 'MISSING_LIVE_CREDENTIALS'
  | 'SANDBOX_ONLY'
  | 'TEST_HARNESS_ONLY';

export function isPesapalEnabled(): boolean {
  return String(process.env.PESAPAL_ENABLED || '').trim().toLowerCase() === 'true';
}

export interface PesapalConfig {
  environment: PesapalEnvironment;
  currency: 'USD';
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
  ipnId?: string;
  callbackUrl?: string;
  liveUsdVerified: boolean;
}

export interface PesapalOrderRequest {
  id: string; // Order / Subscription ID
  currency: string;
  amount: number; // Integer USD cents ($1.00 = 100)
  description: string;
  callbackUrl: string;
  cancellationUrl?: string;
  notificationId?: string;
  billingAddress: {
    emailAddress: string;
    phoneNumber?: string;
    countryCode?: string;
    firstName?: string;
    lastName?: string;
    line1?: string;
    city?: string;
  };
}

export interface PesapalOrderResponse {
  orderTrackingId: string;
  merchantReference: string;
  redirectUrl: string;
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED';
  statusCode?: number;
  error?: string;
  message?: string;
  isSimulated: boolean;
}

export interface PesapalTransactionStatus {
  orderTrackingId: string;
  paymentMethod: string;
  amount: number; // Integer USD cents ($1.00 = 100)
  createdDate: string;
  confirmationCode: string;
  paymentStatus: 'COMPLETED' | 'PENDING' | 'FAILED' | 'REVERSED';
  paymentStatusCode: number;
  paymentStatusDescription: string;
  description: string;
  message: string;
  paymentAccount: string;
  callBackUrl: string;
  statusCode: number;
  merchantReference: string;
  currency: string;
  error?: any;
}

export class PesapalAdapter {
  private forcedEnvironment?: PesapalEnvironment;
  private tokenCache: { token: string; expiresAt: number } | null = null;
  private processedCallbacks: Set<string> = new Set();
  private mockOrders = new Map<
    string,
    { amount: number; currency: string; merchantReference: string; description: string }
  >();

  constructor(forcedEnvironment?: PesapalEnvironment) {
    this.forcedEnvironment = forcedEnvironment;
  }

  private getConfig(): PesapalConfig {
    const envFlags = getFailClosedSecurityFlags(process.env);
    const isProdRuntime = envFlags.isProductionLike;
    const allowLiveInDev = !isProdRuntime && process.env.PESAPAL_ALLOW_LIVE_IN_DEV === 'true';

    let environment: PesapalEnvironment = 'TEST';
    if (this.forcedEnvironment) {
      environment = this.forcedEnvironment;
    } else if (isProdRuntime || allowLiveInDev) {
      const rawEnv = (process.env.PESAPAL_ENV || process.env.PAYMENT_PROVIDER_ENV || 'SANDBOX').toUpperCase();
      if (!envFlags.isStaging && (rawEnv === 'PRODUCTION' || rawEnv === 'PROD' || rawEnv === 'LIVE')) {
        environment = 'PRODUCTION';
      } else if (rawEnv === 'SANDBOX') {
        environment = 'SANDBOX';
      } else if (!isProdRuntime && rawEnv === 'TEST') {
        environment = 'TEST';
      } else {
        environment = 'SANDBOX';
      }
    }

    const baseUrl =
      environment === 'PRODUCTION'
        ? process.env.PESAPAL_PROD_URL || 'https://pay.pesapal.com/v3'
        : process.env.PESAPAL_SANDBOX_URL || 'https://cybqa.pesapal.com/pesapalv3';

    const rawAppUrl =
      process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
        ? process.env.APP_URL.replace(/\/$/, '')
        : 'http://localhost:3000';

    const liveUsdVerified =
      environment === 'PRODUCTION' &&
      String(process.env.PESAPAL_LIVE_USD_VERIFIED || 'false').trim().toLowerCase() === 'true';

    return {
      environment,
      currency: 'USD',
      baseUrl,
      consumerKey: process.env.PESAPAL_CONSUMER_KEY || '',
      consumerSecret: process.env.PESAPAL_CONSUMER_SECRET || '',
      ipnId: process.env.PESAPAL_IPN_ID,
      callbackUrl: process.env.PESAPAL_CALLBACK_URL || `${rawAppUrl}/api/payments/pesapal/callback`,
      liveUsdVerified,
    };
  }

  public getEnvironment(): PesapalEnvironment {
    return this.getConfig().environment;
  }

  public getCallbackUrl(baseUrl?: string): string {
    if (process.env.PESAPAL_CALLBACK_URL) {
      return process.env.PESAPAL_CALLBACK_URL;
    }
    const resolvedBase =
      baseUrl && baseUrl !== 'MY_APP_URL'
        ? baseUrl.replace(/\/$/, '')
        : process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
          ? process.env.APP_URL.replace(/\/$/, '')
          : 'http://localhost:3000';
    return `${resolvedBase}/api/payments/pesapal/callback`;
  }

  public getStatusInfo() {
    const enabled = isPesapalEnabled();
    const config = this.getConfig();
    const credentialsConfigured = Boolean(config.consumerKey && config.consumerSecret);
    const liveUsdVerified = Boolean(
      enabled && config.environment === 'PRODUCTION' && credentialsConfigured && config.liveUsdVerified
    );

    let operationalStatus: PesapalOperationalStatus = 'TEMPORARILY_UNAVAILABLE';
    let notes =
      'Pesapal card payments are temporarily unavailable. Historical payment records, audit trails, and manual audited USD treasury withdrawals remain active.';

    if (enabled) {
      operationalStatus = 'TEST_HARNESS_ONLY';
      notes = 'Automated test harness active (non-live).';

      if (config.environment === 'PRODUCTION') {
        if (!credentialsConfigured) {
          operationalStatus = 'MISSING_LIVE_CREDENTIALS';
          notes =
            'Production Pesapal v3 selected, but live consumer credentials are not configured.';
        } else if (!liveUsdVerified) {
          operationalStatus = 'PENDING_LIVE_USD_VERIFICATION';
          notes =
            'Production Pesapal v3 credentials configured in USD, awaiting verified live USD checkout transaction and settlement confirmation (PESAPAL_LIVE_USD_VERIFIED=false).';
        } else {
          operationalStatus = 'VERIFIED_LIVE';
          notes =
            'Live Production Pesapal v3 USD Checkout verified. Outgoing withdrawals remain governed by dual-control manual treasury settlement.';
        }
      } else if (config.environment === 'SANDBOX') {
        operationalStatus = 'SANDBOX_ONLY';
        notes =
          'Pesapal v3 Sandbox mode active (https://cybqa.pesapal.com/pesapalv3). Not a verified live production payment gateway.';
      }
    }

    return {
      provider: 'Pesapal Payment Gateway v3.0',
      enabled,
      environment: config.environment,
      modeLabel: !enabled
        ? 'DISABLED'
        : config.environment === 'PRODUCTION'
          ? 'LIVE'
          : config.environment === 'SANDBOX'
            ? 'SANDBOX'
            : 'TEST',
      baseUrl: config.baseUrl,
      currency: config.currency,
      callbackUrl: config.callbackUrl,
      isConfiguredForLive: liveUsdVerified,
      credentialsConfigured,
      liveUsdVerified,
      operationalStatus,
      keyConfigured: Boolean(config.consumerKey),
      ipnConfigured: Boolean(config.ipnId),
      supportedChannels: enabled ? ['Visa / MasterCard (USD via Pesapal Hosted Checkout)'] : [],
      supportsDisbursements: false,
      collectionOnly: true,
      payoutMode: 'MANUAL_EXTERNAL_VERIFIED',
      notes,
    };
  }

  /**
   * OAuth 2.0 Bearer Token Request
   */
  public async getAccessToken(): Promise<string> {
    if (!isPesapalEnabled()) {
      throw Object.assign(new Error('Pesapal payment gateway is temporarily unavailable.'), {
        statusCode: 503,
        code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      });
    }
    const config = this.getConfig();
    if (config.environment === 'TEST') {
      return 'TEST_PESAPAL_BEARER_TOKEN_2026';
    }

    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 60000) {
      return this.tokenCache.token;
    }

    const response = await fetch(`${config.baseUrl}/api/Auth/RequestToken`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        consumer_key: config.consumerKey,
        consumer_secret: config.consumerSecret,
      }),
    });

    if (!response.ok) {
      throw new Error(`Pesapal authentication failed (HTTP ${response.status}).`);
    }

    const data = await response.json();
    if (!data.token || data.error) {
      const errMsg = data?.error?.message || data?.message || 'Pesapal Auth response missing token';
      throw new Error(`Pesapal authentication rejected: ${errMsg}`);
    }

    const parsedExpiry = data.expiryDate ? new Date(data.expiryDate).getTime() : NaN;
    const expiryMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 4 * 60 * 1000;
    this.tokenCache = {
      token: data.token,
      expiresAt: expiryMs,
    };

    return data.token;
  }

  /**
   * Register IPN URL with Pesapal (POST /api/URLSetup/RegisterIPN -> returns IPN Notification ID)
   */
  public async registerIpn(url: string, ipnNotificationType: 'GET' | 'POST' = 'POST'): Promise<string> {
    if (!isPesapalEnabled()) {
      throw Object.assign(new Error('Pesapal payment gateway is temporarily unavailable.'), {
        statusCode: 503,
        code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      });
    }
    const config = this.getConfig();
    if (config.environment === 'TEST') {
      return `ipn_sim_${crypto.randomBytes(6).toString('hex')}`;
    }

    const token = await this.getAccessToken();
    const response = await fetch(`${config.baseUrl}/api/URLSetup/RegisterIPN`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        url,
        ipn_notification_type: ipnNotificationType,
      }),
    });

    if (!response.ok) {
      throw new Error(`Pesapal RegisterIPN failed (HTTP ${response.status}).`);
    }

    const data = await response.json();
    if (!data.ipn_id || data.error) {
      const errMsg = data?.error?.message || data?.message || 'Missing ipn_id in response';
      throw new Error(`Failed to register IPN with Pesapal: ${errMsg}`);
    }

    return data.ipn_id;
  }

  /**
   * Submit USD Order to Pesapal Gateway (req.amount is integer USD cents; converted to USD decimal for API)
   */
  public async submitOrder(req: PesapalOrderRequest): Promise<PesapalOrderResponse> {
    const config = this.getConfig();
    const orderTrackingId = `pesa_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    if (!isPesapalEnabled()) {
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: '',
        status: 'FAILED',
        statusCode: 503,
        error: 'Pesapal payment gateway is temporarily unavailable.',
        isSimulated: false,
      };
    }
    const normCurrency = String(req.currency || 'USD').trim().toUpperCase();

    if (normCurrency !== 'USD') {
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: '',
        status: 'FAILED',
        error: `Unsupported currency '${normCurrency}'. Pesapal checkout on AURUM accepts USD only.`,
        isSimulated: config.environment === 'TEST',
      };
    }

    const amountCents = Math.round(Number(req.amount));
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: '',
        status: 'FAILED',
        error: 'Payment amount must be a positive USD integer amount in cents.',
        isSimulated: config.environment === 'TEST',
      };
    }

    if (config.environment === 'TEST') {
      this.mockOrders.set(orderTrackingId, {
        amount: amountCents,
        currency: 'USD',
        merchantReference: req.id,
        description: String(req.description || 'AURUM USD Payment'),
      });
      if (this.mockOrders.size > 1000) {
        const firstKey = this.mockOrders.keys().next().value;
        if (firstKey) this.mockOrders.delete(firstKey);
      }

      const separator = req.callbackUrl.includes('?') ? '&' : '?';
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: `${req.callbackUrl}${separator}OrderTrackingId=${encodeURIComponent(orderTrackingId)}&OrderMerchantReference=${encodeURIComponent(req.id)}`,
        status: 'PENDING',
        message: '[TEST_HARNESS] Order submitted to isolated test harness.',
        isSimulated: true,
      };
    }

    if (!config.consumerKey || !config.consumerSecret) {
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: '',
        status: 'FAILED',
        error: 'Pesapal consumer credentials (PESAPAL_CONSUMER_KEY / PESAPAL_CONSUMER_SECRET) are not configured.',
        isSimulated: false,
      };
    }

    try {
      const token = await this.getAccessToken();
      const callbackUrl = req.callbackUrl || config.callbackUrl || '';
      const notificationId = req.notificationId || config.ipnId;

      if (!notificationId) {
        return {
          orderTrackingId,
          merchantReference: req.id,
          redirectUrl: '',
          status: 'FAILED',
          error: 'Pesapal notification_id (PESAPAL_IPN_ID) is not configured.',
          isSimulated: false,
        };
      }

      // Pesapal v3 expects major USD units (e.g. 5.00 for 500 cents)
      const amountDollars = Number((amountCents / 100).toFixed(2));
      const payload = {
        id: req.id,
        currency: 'USD',
        amount: amountDollars,
        description: String(req.description || 'AURUM Membership Subscription (USD)').slice(0, 100),
        callback_url: callbackUrl,
        cancellation_url: req.cancellationUrl || callbackUrl,
        notification_id: notificationId,
        billing_address: {
          email_address: req.billingAddress.emailAddress,
          phone_number: req.billingAddress.phoneNumber || '',
          country_code: req.billingAddress.countryCode || MARKET_CONFIG.countryCode,
          first_name: req.billingAddress.firstName || 'AURUM',
          last_name: req.billingAddress.lastName || 'Member',
          line_1: req.billingAddress.line1 || MARKET_CONFIG.launchCity,
          city: req.billingAddress.city || MARKET_CONFIG.launchCity,
        },
      };

      const response = await fetch(`${config.baseUrl}/api/Transactions/SubmitOrderRequest`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        return {
          orderTrackingId,
          merchantReference: req.id,
          redirectUrl: '',
          status: 'FAILED',
          statusCode: response.status,
          error: `Pesapal SubmitOrderRequest failed (HTTP ${response.status}).`,
          isSimulated: false,
        };
      }

      const data = await response.json();
      const apiStatusOk = data.status === '200' || data.status === 200;
      const hasRedirect = Boolean(data.order_tracking_id && data.redirect_url);
      const isOk = apiStatusOk && hasRedirect && !data.error;

      return {
        orderTrackingId: data.order_tracking_id || orderTrackingId,
        merchantReference: data.merchant_reference || req.id,
        redirectUrl: data.redirect_url || '',
        status: isOk ? 'PENDING' : 'FAILED',
        statusCode: data.status,
        error: isOk ? undefined : (data?.error?.message || data?.message || 'Pesapal SubmitOrderRequest rejected order.'),
        message: data.message,
        isSimulated: false,
      };
    } catch (err: any) {
      return {
        orderTrackingId,
        merchantReference: req.id,
        redirectUrl: '',
        status: 'FAILED',
        error: err?.message || 'Failed communicating with Pesapal payment gateway.',
        isSimulated: false,
      };
    }
  }

  /**
   * Cancel incomplete/pending Pesapal order (POST /api/Transactions/CancelOrder)
   */
  public async cancelOrder(orderTrackingId: string): Promise<{ status: number; message: string }> {
    if (!isPesapalEnabled()) {
      throw Object.assign(new Error('Pesapal payment gateway is temporarily unavailable.'), {
        statusCode: 503,
        code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      });
    }
    const config = this.getConfig();
    if (config.environment === 'TEST') {
      return { status: 200, message: '[TEST_HARNESS] Order cancelled.' };
    }

    const token = await this.getAccessToken();
    const response = await fetch(`${config.baseUrl}/api/Transactions/CancelOrder`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({ order_tracking_id: orderTrackingId }),
    });

    if (!response.ok) {
      throw new Error(`Pesapal CancelOrder failed (HTTP ${response.status}).`);
    }

    const data = await response.json();
    return {
      status: Number(data.status || 200),
      message: data.message || data?.error?.message || 'Order cancellation processed.',
    };
  }

  /**
   * Authoritative Transaction Status Inquiry (returns amount normalized to integer USD cents)
   */
  public async getTransactionStatus(orderTrackingId: string): Promise<PesapalTransactionStatus> {
    if (!isPesapalEnabled()) {
      throw Object.assign(new Error('Pesapal payment gateway is temporarily unavailable.'), {
        statusCode: 503,
        code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      });
    }
    const config = this.getConfig();
    if (config.environment === 'TEST') {
      const recorded = this.mockOrders.get(orderTrackingId);
      return {
        orderTrackingId,
        paymentMethod: 'CARD',
        amount: recorded?.amount ?? 500, // $5.00 USD in cents
        createdDate: new Date().toISOString(),
        confirmationCode: `CONF-${orderTrackingId.slice(-6).toUpperCase()}`,
        paymentStatus: 'COMPLETED',
        paymentStatusCode: 1,
        paymentStatusDescription: 'Completed',
        description: recorded?.description || 'AURUM Membership Subscription (USD)',
        message: '[TEST_HARNESS] Payment verified in test harness',
        paymentAccount: 'CARD •••• 4242',
        callBackUrl: config.callbackUrl || '',
        statusCode: 1,
        merchantReference: recorded?.merchantReference || `sub_test_${orderTrackingId}`,
        currency: recorded?.currency || 'USD',
      };
    }

    const token = await this.getAccessToken();
    const response = await fetch(
      `${config.baseUrl}/api/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(orderTrackingId)}`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
        },
      }
    );

    if (!response.ok) {
      throw new Error(`Pesapal GetTransactionStatus failed (HTTP ${response.status}).`);
    }

    const data = await response.json();
    const desc = String(data.payment_status_description || '').trim().toLowerCase();
    const statusCodeNum = Number(data.status_code ?? data.payment_status_code ?? 0);
    let normalizedStatus: 'COMPLETED' | 'PENDING' | 'FAILED' | 'REVERSED' = 'PENDING';
    if (desc === 'completed' || (!desc && statusCodeNum === 1)) normalizedStatus = 'COMPLETED';
    else if (desc === 'reversed' || (!desc && statusCodeNum === 3)) normalizedStatus = 'REVERSED';
    else if (desc === 'failed' || desc === 'invalid' || (!desc && statusCodeNum === 2)) normalizedStatus = 'FAILED';
    else if (desc === 'pending') normalizedStatus = 'PENDING';
    else if (statusCodeNum === 1) normalizedStatus = 'COMPLETED';
    else if (statusCodeNum === 3) normalizedStatus = 'REVERSED';
    else if (statusCodeNum === 2) normalizedStatus = 'FAILED';

    // Convert Pesapal major USD units -> integer USD cents for authoritative ledger comparison
    const majorAmount = Number(data.amount ?? 0);
    const amountCents = Number.isFinite(majorAmount) ? Math.round(majorAmount * 100) : 0;

    return {
      orderTrackingId: String(data.order_tracking_id || orderTrackingId || '').trim(),
      paymentMethod: data.payment_method || 'CARD',
      amount: amountCents,
      createdDate: data.created_date || new Date().toISOString(),
      confirmationCode: data.confirmation_code || '',
      paymentStatus: normalizedStatus,
      paymentStatusCode: Number(data.payment_status_code ?? 0),
      paymentStatusDescription: data.payment_status_description || 'Pending',
      description: data.description || '',
      message: data.message || '',
      paymentAccount: data.payment_account || '',
      callBackUrl: data.call_back_url || '',
      statusCode: Number(data.status_code ?? 0),
      merchantReference: String(data.merchant_reference || '').trim(),
      currency: String(data.currency || '').trim().toUpperCase(),
      error: data.error,
    };
  }

  /**
   * Deduplicate and record IPN callback
   */
  public verifyAndRegisterWebhook(callbackId: string): boolean {
    if (this.processedCallbacks.has(callbackId)) {
      return false;
    }
    this.processedCallbacks.add(callbackId);
    if (this.processedCallbacks.size > 10000) {
      const first = Array.from(this.processedCallbacks.values())[0];
      this.processedCallbacks.delete(first);
    }
    return true;
  }
}

export const pesapalAdapter = new PesapalAdapter();
