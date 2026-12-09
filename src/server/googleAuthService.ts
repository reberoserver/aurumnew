/**
 * AURUM Platform — Google OAuth 2.0 / OpenID Connect Service
 *
 * Implements:
 * - Zero-native-dependency RS256 OIDC ID-token verification via Node built-in `node:crypto` + Google JWKS
 * - Cryptographic CSRF `state`, OIDC `nonce`, and PKCE (`S256`) single-use flow protection
 * - Secure Google account registration (`ROLE_MEMBER`) & verified existing-account linking (`LOCAL+GOOGLE`)
 * - Strict account-takeover, suspended/locked user, and duplicate-account prevention
 * - Node.js 20.20.2 / cPanel CloudLinux compatibility (no native C++ addons)
 */

import crypto from 'node:crypto';
import { MARKET_CONFIG } from '../config/market.ts';
import { db, IDatabaseExecutor, generateId, logAudit, toSqlDateTime } from './db.ts';
import {
  attributeReferralOnRegistrationInTrx,
  ensureReferralProfileForUser,
} from './referralService.ts';

export type GoogleAuthIntent = 'LOGIN' | 'REGISTER' | 'CLIENT_LOGIN';

export function isGoogleLoginEnabled(): boolean {
  return String(process.env.GOOGLE_OAUTH_ENABLED || '').trim().toLowerCase() === 'true';
}

export interface GoogleOAuthConfig {
  enabled: boolean;
  configured: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface PendingGoogleOAuthState {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  intent: GoogleAuthIntent;
  referralCode: string | null;
  lang: 'fr' | 'en' | 'ln';
  createdAt: number;
  expiresAt: number;
}

export interface VerifiedGoogleClaims {
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  givenName?: string;
  familyName?: string;
  picture?: string;
}

export interface GoogleAuthenticateResult {
  sessionToken: string;
  userId: string;
  email: string;
  roles: string[];
  isNewUser: boolean;
  linkedExistingAccount: boolean;
  referralAttributed: boolean;
}

export interface GoogleJwksKey {
  kid: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 5000;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const pendingStates = new Map<string, PendingGoogleOAuthState>();

interface JwksCacheEntry {
  keysByKid: Map<string, crypto.KeyObject>;
  fetchedAt: number;
  expiresAt: number;
}

let jwksCache: JwksCacheEntry | null = null;

interface GoogleTestAdapters {
  exchangeCodeForTokens?: (params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string;
  }) => Promise<{ id_token?: string; access_token?: string }>;
  fetchJwks?: () => Promise<{ keys: GoogleJwksKey[]; maxAgeSeconds?: number }>;
  nowMs?: () => number;
}

let testAdapters: GoogleTestAdapters | null = null;

export function setGoogleOAuthAdaptersForTesting(adapters: GoogleTestAdapters | null): void {
  testAdapters = adapters;
  jwksCache = null;
}

export function resetGoogleOAuthStateForTesting(): void {
  pendingStates.clear();
  jwksCache = null;
  testAdapters = null;
}

export function isSyntheticOauthPhone(phone?: string | null): boolean {
  return Boolean(phone && String(phone).startsWith('OAUTH-'));
}

function nowMillis(): number {
  return testAdapters?.nowMs ? testAdapters.nowMs() : Date.now();
}

function isPlaceholderUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    !trimmed ||
    trimmed === 'MY_APP_URL' ||
    trimmed.includes('your-aurum-domain.example')
  );
}

export function getGoogleOAuthConfig(fallbackOrigin?: string): GoogleOAuthConfig {
  const enabled = isGoogleLoginEnabled();
  const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const explicitRedirect = String(process.env.GOOGLE_REDIRECT_URI || '').trim();
  const appUrl = String(process.env.APP_URL || '').trim();

  let redirectUri = explicitRedirect;
  if (!redirectUri) {
    const baseOrigin = !isPlaceholderUrl(appUrl)
      ? appUrl.replace(/\/+$/, '')
      : String(fallbackOrigin || '').replace(/\/+$/, '');
    redirectUri = baseOrigin ? `${baseOrigin}/api/auth/google/callback` : '';
  }

  return {
    enabled,
    configured: enabled && Boolean(clientId && clientSecret && redirectUri),
    clientId,
    clientSecret,
    redirectUri,
  };
}

function pruneExpiredStates(): void {
  const current = nowMillis();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= current) {
      pendingStates.delete(k);
    }
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
}

export function createGoogleAuthorizationUrl(params: {
  fallbackOrigin: string;
  intent?: GoogleAuthIntent;
  referralCode?: string | null;
  lang?: 'fr' | 'en' | 'ln';
}): {
  url: string;
  state: string;
  redirectUri: string;
} {
  if (!isGoogleLoginEnabled()) {
    throw Object.assign(
      new Error('Google Sign-In is temporarily unavailable. Please use email and password.'),
      { statusCode: 503, code: 'GOOGLE_LOGIN_TEMPORARILY_UNAVAILABLE' }
    );
  }

  const cfg = getGoogleOAuthConfig(params.fallbackOrigin);
  if (!cfg.configured) {
    throw Object.assign(
      new Error(
        'Google Sign-In is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment.'
      ),
      { statusCode: 503 }
    );
  }

  pruneExpiredStates();

  const state = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  const intent: GoogleAuthIntent =
    params.intent === 'REGISTER' || params.intent === 'CLIENT_LOGIN' ? params.intent : 'LOGIN';
  const cleanReferralCode =
    params.referralCode && String(params.referralCode).trim()
      ? String(params.referralCode).trim().toUpperCase().slice(0, 40)
      : null;

  const lang: 'fr' | 'en' | 'ln' =
    params.lang === 'en' || params.lang === 'ln' ? params.lang : MARKET_CONFIG.defaultLanguage;

  const createdAt = nowMillis();
  pendingStates.set(state, {
    state,
    nonce,
    codeVerifier,
    redirectUri: cfg.redirectUri,
    intent,
    referralCode: cleanReferralCode,
    lang,
    createdAt,
    expiresAt: createdAt + STATE_TTL_MS,
  });

  const query = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });

  return {
    url: `${GOOGLE_AUTH_ENDPOINT}?${query.toString()}`,
    state,
    redirectUri: cfg.redirectUri,
  };
}

export function consumePendingGoogleState(state: string): PendingGoogleOAuthState | null {
  const key = String(state || '').trim();
  if (!key) return null;
  const entry = pendingStates.get(key);
  if (!entry) return null;
  // Single-use: consume immediately to prevent replay attacks
  pendingStates.delete(key);
  if (entry.expiresAt <= nowMillis()) {
    return null;
  }
  return entry;
}

function parseBase64UrlJson<T = any>(segment: string, label: string): T {
  try {
    const decoded = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(decoded) as T;
  } catch {
    throw Object.assign(new Error(`Malformed Google ID token ${label}.`), { statusCode: 401 });
  }
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 3600;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 3600;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 60 ? Math.min(parsed, 86400) : 3600;
}

async function getGoogleJwksKeys(forceRefresh = false): Promise<Map<string, crypto.KeyObject>> {
  const current = nowMillis();
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > current) {
    return jwksCache.keysByKid;
  }

  if (forceRefresh && jwksCache && current - jwksCache.fetchedAt < 30_000 && !testAdapters?.fetchJwks) {
    return jwksCache.keysByKid;
  }

  let keys: GoogleJwksKey[] = [];
  let maxAgeSeconds = 3600;

  if (testAdapters?.fetchJwks) {
    const res = await testAdapters.fetchJwks();
    keys = res.keys || [];
    maxAgeSeconds = res.maxAgeSeconds || 3600;
  } else {
    const response = await fetch(GOOGLE_JWKS_ENDPOINT, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Failed retrieving Google OIDC public keys (HTTP ${response.status}).`), {
        statusCode: 502,
      });
    }
    maxAgeSeconds = parseMaxAgeSeconds(response.headers.get('cache-control'));
    const body = (await response.json()) as { keys?: GoogleJwksKey[] };
    keys = Array.isArray(body?.keys) ? body.keys : [];
  }

  const keysByKid = new Map<string, crypto.KeyObject>();
  for (const jwk of keys) {
    if (jwk && jwk.kid && jwk.kty === 'RSA' && jwk.n && jwk.e) {
      try {
        const keyObj = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
        keysByKid.set(jwk.kid, keyObj);
      } catch {
        // Ignore malformed JWK entry
      }
    }
  }

  if (keysByKid.size === 0) {
    throw Object.assign(new Error('No valid Google OIDC RSA verification keys available.'), { statusCode: 502 });
  }

  jwksCache = {
    keysByKid,
    fetchedAt: current,
    expiresAt: current + maxAgeSeconds * 1000,
  };

  return keysByKid;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyGoogleIdToken(params: {
  idToken: string;
  expectedClientId: string;
  expectedNonce: string;
}): Promise<VerifiedGoogleClaims> {
  const rawToken = String(params.idToken || '').trim();
  const segments = rawToken.split('.');
  if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
    throw Object.assign(new Error('Invalid Google ID token structure.'), { statusCode: 401 });
  }

  const [headerB64, payloadB64, sigB64] = segments;
  const header = parseBase64UrlJson<{ alg?: string; kid?: string; typ?: string }>(headerB64, 'header');
  const payload = parseBase64UrlJson<Record<string, any>>(payloadB64, 'payload');

  if (header.alg !== 'RS256' || !header.kid) {
    throw Object.assign(new Error('Unsupported Google ID token signing algorithm or missing key ID.'), {
      statusCode: 401,
    });
  }

  let keys = await getGoogleJwksKeys(false);
  let publicKey = keys.get(header.kid);
  if (!publicKey) {
    keys = await getGoogleJwksKeys(true);
    publicKey = keys.get(header.kid);
  }
  if (!publicKey) {
    throw Object.assign(new Error('Google ID token signing key could not be verified.'), { statusCode: 401 });
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = Buffer.from(sigB64, 'base64url');
  const signatureValid = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  if (!signatureValid) {
    throw Object.assign(new Error('Google ID token cryptographic signature verification failed.'), {
      statusCode: 401,
    });
  }

  // Validate OIDC standard claims
  const iss = String(payload.iss || '');
  if (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') {
    throw Object.assign(new Error('Invalid Google ID token issuer.'), { statusCode: 401 });
  }

  const audMatches =
    payload.aud === params.expectedClientId ||
    (Array.isArray(payload.aud) &&
      payload.aud.includes(params.expectedClientId) &&
      payload.azp === params.expectedClientId);
  if (!audMatches) {
    throw Object.assign(new Error('Google ID token audience mismatch.'), { statusCode: 401 });
  }

  const nowSec = Math.floor(nowMillis() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec - 60) {
    throw Object.assign(new Error('Google ID token has expired.'), { statusCode: 401 });
  }

  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + 300) {
    throw Object.assign(new Error('Invalid Google ID token issued-at timestamp.'), { statusCode: 401 });
  }

  const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  if (!tokenNonce || !params.expectedNonce || !timingSafeStringEqual(tokenNonce, params.expectedNonce)) {
    throw Object.assign(new Error('Google ID token nonce mismatch (possible replay attempt).'), {
      statusCode: 401,
    });
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  const emailVerified = payload.email_verified === true;

  if (!sub) {
    throw Object.assign(new Error('Google ID token missing subject identifier.'), { statusCode: 401 });
  }
  if (!email || !EMAIL_REGEX.test(email)) {
    throw Object.assign(new Error('Google ID token missing a valid email address.'), { statusCode: 401 });
  }
  if (!emailVerified) {
    throw Object.assign(
      new Error('Your Google account email address must be verified before signing in to AURUM.'),
      { statusCode: 403 }
    );
  }

  return {
    sub,
    email,
    emailVerified: true,
    name: typeof payload.name === 'string' ? payload.name.trim() : undefined,
    givenName: typeof payload.given_name === 'string' ? payload.given_name.trim() : undefined,
    familyName: typeof payload.family_name === 'string' ? payload.family_name.trim() : undefined,
    picture: typeof payload.picture === 'string' ? payload.picture.trim() : undefined,
  };
}

export async function exchangeGoogleCodeAndVerify(params: {
  code: string;
  pendingState: PendingGoogleOAuthState;
  fallbackOrigin: string;
}): Promise<VerifiedGoogleClaims> {
  const cfg = getGoogleOAuthConfig(params.fallbackOrigin);
  if (!cfg.configured) {
    throw Object.assign(new Error('Google Sign-In is not configured on this server.'), { statusCode: 503 });
  }

  let tokenPayload: { id_token?: string; access_token?: string };

  if (testAdapters?.exchangeCodeForTokens) {
    tokenPayload = await testAdapters.exchangeCodeForTokens({
      code: params.code,
      codeVerifier: params.pendingState.codeVerifier,
      redirectUri: params.pendingState.redirectUri,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
    });
  } else {
    const form = new URLSearchParams({
      code: params.code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: params.pendingState.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: params.pendingState.codeVerifier,
    });

    const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    const rawText = await tokenRes.text();
    let parsed: any = {};
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = {};
    }

    if (!tokenRes.ok) {
      const desc = parsed?.error_description || parsed?.error || `HTTP ${tokenRes.status}`;
      throw Object.assign(new Error(`Google authorization code exchange failed: ${desc}`), {
        statusCode: 401,
      });
    }
    tokenPayload = parsed;
  }

  if (!tokenPayload?.id_token) {
    throw Object.assign(new Error('Google token response did not include an OpenID Connect ID token.'), {
      statusCode: 401,
    });
  }

  return verifyGoogleIdToken({
    idToken: tokenPayload.id_token,
    expectedClientId: cfg.clientId,
    expectedNonce: params.pendingState.nonce,
  });
}

function parseLockedUntilMs(lockedUntil: unknown): number | null {
  if (!lockedUntil) return null;
  if (lockedUntil instanceof Date) return lockedUntil.getTime();
  const str = String(lockedUntil);
  const parsed = new Date(str.includes('T') || str.endsWith('Z') ? str : `${str}Z`).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveDisplayNames(claims: VerifiedGoogleClaims): { firstName: string; lastName: string } {
  const cleanGiven = (claims.givenName || '').trim().slice(0, 100);
  const cleanFamily = (claims.familyName || '').trim().slice(0, 100);
  if (cleanGiven && cleanFamily) {
    return { firstName: cleanGiven, lastName: cleanFamily };
  }
  const fullParts = (claims.name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (fullParts.length >= 2) {
    return {
      firstName: (cleanGiven || fullParts[0]).slice(0, 100),
      lastName: (cleanFamily || fullParts.slice(1).join(' ')).slice(0, 100),
    };
  }
  if (fullParts.length === 1) {
    return {
      firstName: (cleanGiven || fullParts[0]).slice(0, 100),
      lastName: cleanFamily || 'Member',
    };
  }
  const emailLocal = claims.email.split('@')[0]?.replace(/[^a-zA-Z0-9._-]/g, '') || 'AURUM';
  return {
    firstName: cleanGiven || emailLocal.slice(0, 50) || 'AURUM',
    lastName: cleanFamily || 'Member',
  };
}

export async function authenticateWithVerifiedGoogleClaims(params: {
  claims: VerifiedGoogleClaims;
  intent: GoogleAuthIntent;
  referralCode?: string | null;
  preferredLanguage?: 'fr' | 'en' | 'ln';
  ipAddress: string;
  userAgent: string;
  deviceFingerprint?: string | null;
}): Promise<GoogleAuthenticateResult> {
  const { claims, intent } = params;
  if (!claims.emailVerified) {
    throw Object.assign(new Error('Google account email is not verified.'), { statusCode: 403 });
  }

  const normalizedEmail = claims.email.trim().toLowerCase();
  const nowSql = toSqlDateTime();
  const expiresAt = toSqlDateTime(new Date(Date.now() + 7 * 86400000));
  const sessionToken = generateId('sess');

  let auditAction: 'GOOGLE_USER_REGISTERED' | 'GOOGLE_ACCOUNT_LINKED' | 'GOOGLE_USER_LOGGED_IN' =
    'GOOGLE_USER_LOGGED_IN';
  let auditDetails: Record<string, unknown> = {};

  const result = await db.transaction<GoogleAuthenticateResult>(async (trx: IDatabaseExecutor) => {
    // 1. Primary lookup by immutable Google subject identifier (`google_sub`)
    let existingUser = await trx.queryOne<any>(
      'SELECT * FROM users WHERE google_sub = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
      [claims.sub]
    );

    let linkedExistingAccount = false;

    // 2. Fallback lookup by normalized verified email for existing account linking
    if (!existingUser) {
      existingUser = await trx.queryOne<any>(
        'SELECT * FROM users WHERE LOWER(email) = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
        [normalizedEmail]
      );

      if (existingUser) {
        if (existingUser.google_sub && existingUser.google_sub !== claims.sub) {
          throw Object.assign(
            new Error(
              'This email address is already linked to a different Google account. Sign in with the original linked Google account or use your email and password.'
            ),
            { statusCode: 409 }
          );
        }
        linkedExistingAccount = true;
      }
    }

    if (existingUser) {
      if (Number(existingUser.is_demo) === 1) {
        throw Object.assign(new Error('Demo accounts have been permanently disabled.'), {
          statusCode: 403,
        });
      }
      // Account lockout and compliance status checks
      const lockedMs = parseLockedUntilMs(existingUser.locked_until);
      if (lockedMs !== null && lockedMs > Date.now()) {
        const remainingMinutes = Math.ceil((lockedMs - Date.now()) / 60000);
        throw Object.assign(
          new Error(
            `Account is temporarily locked due to excessive failed attempts. Please retry in ${remainingMinutes} minutes.`
          ),
          { statusCode: 423 }
        );
      }

      if (existingUser.status === 'SUSPENDED') {
        throw Object.assign(new Error('Account suspended. Please contact compliance@aurum.cd.'), {
          statusCode: 403,
        });
      }
      if (existingUser.status === 'DEACTIVATED') {
        throw Object.assign(new Error('This account has been deactivated.'), { statusCode: 403 });
      }

      const roleRows = await trx.queryAll<any>('SELECT role_id FROM user_roles WHERE user_id = ?', [
        existingUser.id,
      ]);
      const roles = roleRows.map((r) => r.role_id);

      if (intent === 'CLIENT_LOGIN' && !roles.includes('ROLE_CLIENT')) {
        throw Object.assign(
          new Error(
            'This account is not registered as an External Business Client. Please use the standard Member/Admin sign-in.'
          ),
          { statusCode: 403 }
        );
      }

      if (roles.includes('ROLE_CLIENT')) {
        const clientRow = await trx.queryOne<any>('SELECT id FROM external_clients WHERE user_id = ? LIMIT 1', [
          existingUser.id,
        ]);
        if (!clientRow) {
          throw Object.assign(new Error('External client profile missing.'), { statusCode: 404 });
        }
      }

      if (linkedExistingAccount) {
        const nextProvider =
          existingUser.auth_provider === 'GOOGLE' ? 'GOOGLE' : 'LOCAL+GOOGLE';
        await trx.execute(
          `UPDATE users
           SET google_sub = ?,
               auth_provider = ?,
               email_verified_at = COALESCE(email_verified_at, ?),
               last_login_at = ?,
               failed_login_attempts = 0,
               locked_until = NULL,
               updated_at = ?
           WHERE id = ?`,
          [claims.sub, nextProvider, nowSql, nowSql, nowSql, existingUser.id]
        );
        auditAction = 'GOOGLE_ACCOUNT_LINKED';
        auditDetails = {
          email: normalizedEmail,
          googleSub: claims.sub,
          previousEmailVerified: Boolean(existingUser.email_verified_at),
          roles,
        };
      } else {
        await trx.execute(
          `UPDATE users
           SET email_verified_at = COALESCE(email_verified_at, ?),
               last_login_at = ?,
               failed_login_attempts = 0,
               locked_until = NULL,
               updated_at = ?
           WHERE id = ?`,
          [nowSql, nowSql, nowSql, existingUser.id]
        );
        auditAction = 'GOOGLE_USER_LOGGED_IN';
        auditDetails = {
          email: existingUser.email,
          googleSub: claims.sub,
          roles,
        };
      }

      await trx.execute(
        `INSERT INTO login_sessions (id, user_id, session_token, ip_address, user_agent, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          generateId('s'),
          existingUser.id,
          sessionToken,
          params.ipAddress,
          (params.userAgent || '').slice(0, 500) || null,
          expiresAt,
        ]
      );

      return {
        sessionToken,
        userId: existingUser.id,
        email: existingUser.email,
        roles,
        isNewUser: false,
        linkedExistingAccount,
        referralAttributed: false,
      };
    }

    // 3. No existing user found
    if (intent === 'CLIENT_LOGIN') {
      throw Object.assign(
        new Error(
          'No External Business Client account exists for this Google email. Please complete Business Client registration first.'
        ),
        { statusCode: 404 }
      );
    }

    const userId = generateId('usr');
    const syntheticPhone = `OAUTH-GOOG-${crypto.randomBytes(6).toString('hex')}`;
    // Unmatchable high-entropy password placeholder so password login cannot succeed unless password is explicitly set later
    const unloginablePasswordHash = `!GOOGLE_OAUTH_ONLY!${crypto.randomBytes(32).toString('hex')}`;
    const { firstName, lastName } = resolveDisplayNames(claims);
    const avatarUrl =
      claims.picture && claims.picture.startsWith('https://') ? claims.picture.slice(0, 500) : null;

    await trx.execute(
      `INSERT INTO users (
        id, email, phone_number, password_hash, google_sub, auth_provider,
        status, account_type, email_verified_at, last_login_at, phone_verified_at
      )
      VALUES (?, ?, ?, ?, ?, 'GOOGLE', 'ACTIVE', 'MEMBER', ?, ?, NULL)`,
      [userId, normalizedEmail, syntheticPhone, unloginablePasswordHash, claims.sub, nowSql, nowSql]
    );

    const preferredLang: 'fr' | 'en' | 'ln' =
      params.preferredLanguage === 'en' || params.preferredLanguage === 'ln'
        ? params.preferredLanguage
        : MARKET_CONFIG.defaultLanguage;

    await trx.execute(
      `INSERT INTO user_profiles (
        user_id, first_name, last_name, national_id, country_code, city, preferred_currency, avatar_url, momo_number, momo_account_name, preferred_language
      )
      VALUES (?, ?, ?, NULL, 'CD', 'Kinshasa', ?, ?, NULL, ?, ?)`,
      [userId, firstName, lastName, MARKET_CONFIG.primaryCurrency, avatarUrl, `${firstName} ${lastName}`.slice(0, 150), preferredLang]
    );

    // Strictly assign ROLE_MEMBER only on self-registration
    await trx.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [
      userId,
      'ROLE_MEMBER',
    ]);

    await trx.execute(
      `INSERT INTO wallets (
        id, user_id, currency, pending_balance, approved_balance, available_balance, reserved_payout_balance, total_paid_earnings
      )
      VALUES (?, ?, ?, 0, 0, 0, 0, 0)`,
      [generateId('wal'), userId, MARKET_CONFIG.primaryCurrency]
    );

    await trx.execute(
      `INSERT INTO user_kyc (id, user_id, document_type, document_number, status)
       VALUES (?, ?, 'NATIONAL_ID', 'PENDING', 'UNSUBMITTED')`,
      [generateId('kyc'), userId]
    );

    await ensureReferralProfileForUser(userId, trx);

    let referralInfo: any = null;
    if (params.referralCode && params.referralCode.trim()) {
      const attr = await attributeReferralOnRegistrationInTrx(trx, {
        referralCode: params.referralCode.trim(),
        referredUserId: userId,
        referredType: 'MEMBER',
        referredEmail: normalizedEmail,
        referredPhone: '',
        referredNationalId: null,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        deviceFingerprint: params.deviceFingerprint,
      });
      referralInfo = attr.referral;
    }

    await trx.execute(
      `INSERT INTO login_sessions (id, user_id, session_token, ip_address, user_agent, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        generateId('s'),
        userId,
        sessionToken,
        params.ipAddress,
        (params.userAgent || '').slice(0, 500) || null,
        expiresAt,
      ]
    );

    auditAction = 'GOOGLE_USER_REGISTERED';
    auditDetails = {
      email: normalizedEmail,
      googleSub: claims.sub,
      referralCodeUsed: referralInfo?.referral_code_used || null,
    };

    return {
      sessionToken,
      userId,
      email: normalizedEmail,
      roles: ['ROLE_MEMBER'],
      isNewUser: true,
      linkedExistingAccount: false,
      referralAttributed: Boolean(referralInfo),
    };
  });

  await logAudit(result.userId, auditAction, 'USER', result.userId, auditDetails, params.ipAddress);
  return result;
}
