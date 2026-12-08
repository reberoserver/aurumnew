import crypto from 'node:crypto';
import type { IDatabaseExecutor } from './db.ts';

export function canonicalizeJson(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return 0;
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeJson(item)));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const k of keys) {
      if (record[k] !== undefined) {
        out[k] = canonicalizeJson(record[k]);
      }
    }
    return out;
  }
  return value;
}

export function computeCanonicalPayloadHash(payload: Record<string, unknown>): string {
  const normalized = canonicalizeJson(payload);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function timingSafeEqualHex(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a).trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(String(b).trim().toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function normalizePhoneForIdempotency(raw: unknown): string {
  return String(raw || '')
    .trim()
    .replace(/[\s\-().]/g, '');
}

export function resolveRequestIdempotencyKey(params: {
  headerValue: unknown;
  bodyValue: unknown;
  fallbackPrefix: string;
  generateId: (prefix?: string) => string;
}): string {
  const headerRaw = typeof params.headerValue === 'string' ? params.headerValue.trim() : '';
  const bodyRaw = typeof params.bodyValue === 'string' ? params.bodyValue.trim() : '';

  if (headerRaw.length > 128 || bodyRaw.length > 128) {
    throw Object.assign(new Error('idempotencyKey must be at most 128 characters.'), {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }
  if (/[\r\n\0]/.test(headerRaw) || /[\r\n\0]/.test(bodyRaw)) {
    throw Object.assign(new Error('idempotencyKey contains invalid control characters.'), {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }
  if (headerRaw && bodyRaw && headerRaw !== bodyRaw) {
    throw Object.assign(
      new Error('Conflicting Idempotency-Key header and body idempotencyKey values.'),
      { statusCode: 400, code: 'INVALID_IDEMPOTENCY_KEY' }
    );
  }

  return headerRaw || bodyRaw || params.generateId(params.fallbackPrefix);
}

export function buildIdempotencyConflictError(
  message = 'Idempotency key conflict: key is already bound to a different owner, operation, or request payload.'
): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), {
    statusCode: 409,
    code: 'IDEMPOTENCY_KEY_CONFLICT',
  });
}

export function isDuplicateKeyConstraintError(err: unknown): boolean {
  const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
  if (!e) return false;
  if (e.code === 'ER_DUP_ENTRY' || Number(e.errno) === 1062) return true;
  if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  const msg = String(e.message || '');
  return /UNIQUE constraint failed|Duplicate entry/i.test(msg);
}

export interface IdempotencyClaimInput {
  idempotencyKey: string;
  ownerId: string;
  operationType: string;
  amount: number;
  currency: string;
  referenceType?: string | null;
  referenceId?: string | null;
  payloadHash: string;
  createdAt?: string;
}

export async function claimOrVerifyIdempotencyKeyInTrx(
  trx: IDatabaseExecutor,
  input: IdempotencyClaimInput
): Promise<{ claimed: boolean; existingRecord: any | null }> {
  const key = String(input.idempotencyKey || '').trim();
  if (!key || key.length > 140) {
    throw Object.assign(new Error('Valid idempotencyKey (1..140 characters) is required.'), {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }

  const normalizedOp = String(input.operationType || '').trim().toUpperCase();
  const normalizedCurrency = String(input.currency || 'USD').trim().toUpperCase();
  const createdAt = input.createdAt || new Date().toISOString().slice(0, 19).replace('T', ' ');

  const ins = await trx.execute(
    `INSERT OR IGNORE INTO financial_idempotency_keys (
      idempotency_key, owner_id, operation_type, amount, currency,
      reference_type, reference_id, payload_hash, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      key,
      String(input.ownerId),
      normalizedOp,
      Number(input.amount),
      normalizedCurrency,
      input.referenceType ? String(input.referenceType).trim().toUpperCase() : null,
      input.referenceId ? String(input.referenceId).trim() : null,
      input.payloadHash,
      createdAt,
    ]
  );

  if (ins.changes === 1) {
    return { claimed: true, existingRecord: null };
  }

  const existing = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [key]
  );
  if (!existing) {
    throw buildIdempotencyConflictError();
  }

  const normalizedRefType = input.referenceType ? String(input.referenceType).trim().toUpperCase() : null;
  const normalizedRefId = input.referenceId ? String(input.referenceId).trim() : null;
  const existingRefType = existing.reference_type ? String(existing.reference_type).trim().toUpperCase() : null;
  const existingRefId = existing.reference_id ? String(existing.reference_id).trim() : null;

  const ownerMatch = String(existing.owner_id) === String(input.ownerId);
  const opMatch = String(existing.operation_type || '').trim().toUpperCase() === normalizedOp;
  const amountMatch = Number(existing.amount) === Number(input.amount);
  const currencyMatch = String(existing.currency || '').trim().toUpperCase() === normalizedCurrency;
  const refTypeMatch = existingRefType === normalizedRefType;
  const refIdMatch = existingRefId === normalizedRefId;
  const hashMatch = timingSafeEqualHex(existing.payload_hash, input.payloadHash);

  if (!ownerMatch || !opMatch || !amountMatch || !currencyMatch || !refTypeMatch || !refIdMatch || !hashMatch) {
    throw buildIdempotencyConflictError();
  }

  return { claimed: false, existingRecord: existing };
}
