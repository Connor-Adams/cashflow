import crypto from 'crypto';

export function hashContent(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function rowFingerprint(payload: {
  accountId: number;
  date: string;
  amount: number;
  currency: string;
  merchantRaw: string;
  sourceReference: string | null;
}): string {
  const data = {
    accountId: payload.accountId,
    date: payload.date,
    amount: String(payload.amount),
    currency: String(payload.currency || '').toUpperCase(),
    merchantRaw: String(payload.merchantRaw || ''),
    sourceReference: payload.sourceReference || null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/**
 * Hash over only the bank-stable identity of a transaction: account, date,
 * amount, currency, merchantRaw. Deliberately excludes both `merchantClean`
 * (drifts as normalizeMerchant evolves) and `sourceReference` (Amex flips
 * NULL → AT… when txns leave the ~30-day pending window). It is the primary
 * dedup key in `findExistingForDedup` and is NOT unique: two identical charges
 * share it. `sourceRowFingerprint` is the unique one (see `repeatFingerprint`).
 */
export function stableIdentityFingerprint(payload: {
  accountId: number;
  date: string;
  amount: number;
  currency: string;
  merchantRaw: string;
}): string {
  const data = {
    accountId: payload.accountId,
    date: payload.date,
    amount: String(payload.amount),
    currency: String(payload.currency || '').toUpperCase(),
    merchantRaw: String(payload.merchantRaw || ''),
  };
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/**
 * Fingerprint for the nth stored copy of a row whose source line is identical
 * to another (two transit taps of the same fare on one day). `transactions` has
 * a unique index on (account_id, source_row_fingerprint), so the copies cannot
 * share one.
 *
 * The first copy keeps `base` unchanged, which is what every row stored before
 * this existed carries; only the later copies get a derived value.
 */
export function repeatFingerprint(base: string, occurrence: number): string {
  return occurrence <= 1 ? base : stableFingerprint({ base, occurrence });
}

export function stableFingerprint(payload: Record<string, unknown>): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}
