/**
 * /api/sync — local-first encrypted backup & restore endpoints (Cashflow #239).
 *
 *   POST /api/sync/backup         create a passphrase-encrypted bundle
 *   POST /api/sync/restore/preview decrypt + report what WOULD restore
 *   POST /api/sync/restore         decrypt + apply (merge into an empty household)
 *   GET  /api/sync/history         list past backup/restore events
 *
 * Endpoints are scoped to the caller's active household. Rate-limited
 * via aiSuggestLimiter because each call does CPU-heavy PBKDF2 work
 * plus a full per-household table scan.
 *
 * The wire format is JSON for portability: the bundle is base64-encoded
 * inside a `bundle` field. The browser decodes/encodes base64 natively
 * and the user downloads the JSON file directly.
 */
import { Router, type Request, type RequestHandler } from 'express';
import { currentAuth } from '../auth/middleware';
import { isHouseholdOwner } from '../auth/scope';
import { sequelize, SyncBackup } from '../models';
import {
  BUNDLE_SCHEMA_VERSION,
  bundleStats,
  decryptBundle,
  encryptBundle,
  type BundlePayload,
} from '../sync/bundleFormat';
import { buildBundle } from '../sync/buildBundle';
import { restoreBundle } from '../sync/restoreBundle';
import { largeJsonBody } from '../http/jsonBody';
import { aiSuggestLimiter } from './aiRateLimit';

const router = Router();

const BUNDLE_ENVELOPE_VERSION = 1;
const MIN_PASSPHRASE_LEN = 8;
const MAX_BUNDLE_BYTES = 25 * 1024 * 1024; // 25 MB cap to prevent OOM
/** Body parser for the restore routes: whatever /backup may hand out must fit,
 *  plus the passphrase and JSON around it. */
const restoreBody = largeJsonBody(MAX_BUNDLE_BYTES + 64 * 1024);

function validatePassphrase(value: unknown): string {
  if (typeof value !== 'string' || value.length < MIN_PASSPHRASE_LEN) {
    throw badRequest(`passphrase must be a string of at least ${MIN_PASSPHRASE_LEN} characters`);
  }
  return value;
}

function badRequest(message: string): Error & { status: number } {
  const e = new Error(message) as Error & { status: number };
  e.status = 400;
  return e;
}

/**
 * Backup and restore operate on the WHOLE household: backup exfiltrates every
 * member's data, and restore writes into it. These are owner-gated by the same
 * posture household member removal already enforces — a non-owner member must
 * not be able to export or overwrite the household (#836).
 *
 * Gate via the shared {@link isHouseholdOwner}, which also admits a superadmin
 * (consistent with feedback review and the rest of the owner-gated surface). A
 * superadmin already reads every household via the scope helpers, and sync is
 * bound to the caller's *active* household, so this widens nothing they cannot
 * already reach — it just folds the gate onto the canonical helper. (#836's AC
 * said strictly role==='owner'; #816's superadmin carve-out supersedes it.)
 *
 * A middleware rather than a check inside the handlers, so that it also runs
 * before the restore routes parse their large body.
 */
const requireOwner: RequestHandler = (req, _res, next) => {
  if (isHouseholdOwner(req)) {
    next();
    return;
  }
  const e = new Error('Only the household owner can back up or restore data') as Error & {
    status: number;
  };
  e.status = 403;
  next(e);
};

/**
 * POST /api/sync/backup { passphrase }
 *
 * Builds a bundle for the active household, encrypts it with the
 * user-supplied passphrase, records a row in sync_backups, and
 * returns the base64 bundle + metadata.
 */
router.post('/backup', aiSuggestLimiter, requireOwner, async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    const passphrase = validatePassphrase(req.body?.passphrase);

    const payload = await buildBundle(sequelize, {
      householdId: auth.household.id,
      origin: `cashflow/${process.env.npm_package_version ?? 'dev'}`,
    });
    const bundle = encryptBundle(passphrase, payload);
    const stats = bundleStats(bundle, payload);

    if (stats.bytes > MAX_BUNDLE_BYTES) {
      throw badRequest(`bundle size ${stats.bytes} bytes exceeds limit ${MAX_BUNDLE_BYTES}`);
    }

    await SyncBackup.create({
      householdId: auth.household.id,
      userId: auth.user.id,
      kind: 'backup',
      bundleVersion: BUNDLE_ENVELOPE_VERSION,
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      bundleBytes: stats.bytes,
      tableCounts: stats.tableCounts,
    });

    res.json({
      bundle,
      bundleVersion: BUNDLE_ENVELOPE_VERSION,
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      createdAt: payload.createdAt,
      origin: payload.origin,
      bundleBytes: stats.bytes,
      rowCount: stats.rowCount,
      tableCounts: stats.tableCounts,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Validate `{ passphrase, bundle }` on a restore/preview request and decrypt
 * the bundle. Every failure is a 400 — a bad passphrase or tampered file is
 * user error, not a server fault.
 */
function decryptRequestBundle(req: Request): { bundle: string; payload: BundlePayload } {
  const passphrase = validatePassphrase(req.body?.passphrase);
  const bundle = req.body?.bundle;
  if (typeof bundle !== 'string' || bundle.length === 0) {
    throw badRequest('bundle is required (base64 string)');
  }
  if (bundle.length > MAX_BUNDLE_BYTES) {
    throw badRequest('bundle exceeds maximum allowed size');
  }
  try {
    return { bundle, payload: decryptBundle(passphrase, bundle) };
  } catch (err) {
    const message =
      err instanceof Error && /version|schema|too short|empty/.test(err.message)
        ? err.message
        : 'Unable to decrypt bundle (bad passphrase or tampered file)';
    throw badRequest(message);
  }
}

/**
 * POST /api/sync/restore/preview { passphrase, bundle }
 *
 * Decrypts the bundle and returns row counts + source metadata
 * WITHOUT writing anything. UI uses this to confirm the user picked
 * the right file before they commit.
 */
router.post('/restore/preview', aiSuggestLimiter, requireOwner, restoreBody, async (req, res, next) => {
  try {
    const { bundle, payload } = decryptRequestBundle(req);

    const stats = bundleStats(bundle, payload);
    res.json({
      sourceHouseholdId: payload.sourceHouseholdId,
      createdAt: payload.createdAt,
      origin: payload.origin,
      schemaVersion: payload.schemaVersion,
      bundleBytes: stats.bytes,
      rowCount: stats.rowCount,
      tableCounts: stats.tableCounts,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Restore is merge-only. Replace mode (wipe the household, then insert) was
 * removed because the wipe ON DELETE CASCADEs into receipts, order links,
 * labels, tax metadata, investment activity, etc. that the bundle never
 * carries. An old client still sending mode=replace gets a 400 — never a wipe.
 * An absent `mode` means merge; anything else is rejected rather than guessed.
 */
function validateRestoreMode(value: unknown): void {
  if (value === undefined || value === null || value === 'merge') return;
  if (value === 'replace') {
    throw badRequest(
      'Replace mode has been removed: it deleted data the backup cannot restore (receipts, labels, tax metadata, investment activity). Restore with mode=merge into an empty household instead.',
    );
  }
  throw badRequest(`Unsupported restore mode ${JSON.stringify(value)}; only "merge" is supported`);
}

/**
 * POST /api/sync/restore { passphrase, bundle, mode? }
 *
 * Decrypts the bundle and merges it into the active household, which must be
 * empty (restoreBundle refuses otherwise). `mode` is optional and may only be
 * 'merge'. Records a row in sync_backups for audit.
 */
router.post('/restore', aiSuggestLimiter, requireOwner, restoreBody, async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    validateRestoreMode(req.body?.mode);
    const { bundle, payload } = decryptRequestBundle(req);

    let result;
    try {
      result = await restoreBundle(sequelize, payload, {
        householdId: auth.household.id,
        userId: auth.user.id,
        dryRun: false,
      });
    } catch (err) {
      // restoreBundle's "target household is not empty" refusal is
      // user-facing — surface it as a 400 the UI can show verbatim.
      const message = err instanceof Error ? err.message : 'restore failed';
      if (/Refusing to restore/i.test(message)) {
        throw badRequest(message);
      }
      throw err;
    }

    const stats = bundleStats(bundle, payload);
    await SyncBackup.create({
      householdId: auth.household.id,
      userId: auth.user.id,
      kind: 'restore',
      bundleVersion: BUNDLE_ENVELOPE_VERSION,
      schemaVersion: payload.schemaVersion,
      bundleBytes: stats.bytes,
      tableCounts: result.inserted,
    });

    res.json({
      inserted: result.inserted,
      skipped: result.skipped,
      sourceHouseholdId: payload.sourceHouseholdId,
      createdAt: payload.createdAt,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/sync/history
 *
 * Lists the past backup/restore events for the active household.
 */
router.get('/history', async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1),
      200,
    );

    const rows = await SyncBackup.findAll({
      where: { householdId: auth.household.id },
      order: [['createdAt', 'DESC']],
      limit,
    });
    res.json({
      data: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        bundleVersion: r.bundleVersion,
        schemaVersion: r.schemaVersion,
        bundleBytes: r.bundleBytes,
        tableCounts: r.tableCounts,
        createdAt: r.createdAt,
      })),
    });
  } catch (e) {
    next(e);
  }
});

export default router;
