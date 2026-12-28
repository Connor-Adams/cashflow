/**
 * Data export routes (issue #302).
 *
 * Mounted on `/api/me` (so route paths here are relative to that prefix):
 *   GET    /api/me/exports              — list user's exports newest-first
 *   POST   /api/me/export               — request a new export (201)
 *   GET    /api/me/export/:id           — status of one export
 *   GET    /api/me/export/:id/download  — stream ZIP (requires valid signed URL)
 *
 * Security notes:
 *  - All routes require session auth (`requireAuth`).
 *  - Download requires a valid HMAC signature binding (exportId, userId, exp)
 *    so a signed URL issued to user A cannot be replayed by user B (AC #13).
 *  - Download returns 410 Gone for expired archives; 403 for bad/missing sig.
 *  - Only one in-flight export per user (409 EXPORT_IN_FLIGHT). An export that
 *    outlived its process does not count (see failInterruptedExports).
 *
 * Express 4 does not catch a rejected async handler: an uncaught database error
 * here ends the whole process. Every handler hands its errors to `next`.
 */
import { Router, type Request, type Response } from 'express';
import { Op, type Transaction } from 'sequelize';
import { sequelize, User } from '../models';
import { DataExport } from '../models/DataExport';
import { requireAuth, currentAuth } from '../auth/middleware';
import { apiReadLimiter, apiWriteLimiter } from './apiRateLimit';
import { runUserDataExport } from '../jobs/definitions/userDataExport';
import { buildSignedParams, verifySignedParams } from '../services/signedUrl';
import { openExportStream } from '../services/dataExportArchive';
import { logger } from '../observability/logger';

const router = Router();
router.use(requireAuth);

// ---------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------

type ExportRow = {
  id: number;
  status: string;
  requestedAt: string;
  readyAt: string | null;
  expiresAt: string | null;
  byteSize: number | null;
  errorMessage: string | null;
  downloadUrl: string | null;
};

function serializeExport(row: DataExport, req: Request): ExportRow {
  const auth = currentAuth(req);
  let downloadUrl: string | null = null;

  if (row.status === 'ready' && row.storageKey && row.expiresAt) {
    const params = buildSignedParams(row.id, auth.user.id, row.expiresAt);
    downloadUrl =
      `/api/me/export/${row.id}/download?exp=${params.exp}&sig=${params.sig}`;
  }

  return {
    id: row.id,
    status: row.status,
    requestedAt: (row.requestedAt ?? row.createdAt).toISOString(),
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    byteSize: row.byteSize ?? null,
    errorMessage: row.errorMessage ?? null,
    downloadUrl,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Far longer than an export takes; a row untouched for this long is dead. */
const EXPORT_INTERRUPTED_AFTER_MS = 30 * 60 * 1000;

/**
 * Exports run inside the API process, so a restart leaves their row `queued` or
 * `running` with nobody working on it. Left alone it would block the user for
 * good: the POST answers 409 and the settings page disables its button while
 * any row is in flight. Fail such rows before reporting on them.
 */
async function failInterruptedExports(userId: number, transaction?: Transaction): Promise<void> {
  const [interrupted] = await DataExport.update(
    {
      status: 'failed',
      errorMessage: 'The export was interrupted before it finished. Please request a new one.',
    },
    {
      where: {
        userId,
        status: { [Op.in]: ['queued', 'running'] },
        updatedAt: { [Op.lt]: new Date(Date.now() - EXPORT_INTERRUPTED_AFTER_MS) },
      },
      transaction,
    },
  );
  if (interrupted > 0) logger.warn({ userId, interrupted }, 'data_export_interrupted');
}

/**
 * Queue an export, or return the one already in flight.
 *
 * The user row is locked across the check and the insert, so two requests sent
 * together (a double click, two tabs) cannot both find nothing in flight.
 */
async function queueExport(userId: number): Promise<{ row: DataExport; queued: boolean }> {
  return sequelize.transaction(async (transaction) => {
    await failInterruptedExports(userId, transaction);
    await User.findByPk(userId, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
    const inFlight = await DataExport.findOne({
      where: { userId, status: { [Op.in]: ['queued', 'running'] } },
      transaction,
    });
    if (inFlight) return { row: inFlight, queued: false };
    const row = await DataExport.create(
      {
        userId,
        status: 'queued',
        readyAt: null,
        expiresAt: null,
        storageKey: null,
        byteSize: null,
        errorMessage: null,
      },
      { transaction },
    );
    return { row, queued: true };
  });
}

/** A positive whole number JavaScript can represent exactly, or null. */
function parseExportId(raw: string): number | null {
  const id = /^\d+$/.test(raw) ? Number(raw) : 0;
  return id > 0 && Number.isSafeInteger(id) ? id : null;
}

/** The caller's export named by `:id`, or null after answering 400/404. */
async function findOwnExport(req: Request, res: Response): Promise<DataExport | null> {
  const id = parseExportId(req.params.id);
  if (id === null) {
    res.status(400).json({ error: 'Invalid export id' });
    return null;
  }
  const row = await DataExport.findOne({ where: { id, userId: currentAuth(req).user.id } });
  if (!row) res.status(404).json({ error: 'Not found' });
  return row;
}

// ---------------------------------------------------------------------------
// GET /api/me/exports
// ---------------------------------------------------------------------------

router.get('/exports', apiReadLimiter, async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    await failInterruptedExports(auth.user.id);
    const rows = await DataExport.findAll({
      where: { userId: auth.user.id },
      order: [['requestedAt', 'DESC']],
    });
    res.json({ data: rows.map((r) => serializeExport(r, req)) });
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// POST /api/me/export
// ---------------------------------------------------------------------------

router.post('/export', apiWriteLimiter, async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    const userId = auth.user.id;

    const { row: exportRow, queued } = await queueExport(userId);
    if (!queued) {
      res.status(409).json({
        error: 'EXPORT_IN_FLIGHT',
        message:
          'An export is already being prepared. We will notify you when it is ready.',
        exportId: exportRow.id,
      });
      return;
    }

    // Fire background job (non-blocking) (AC #2)
    setImmediate(() => {
      void runUserDataExport(exportRow.id).catch((err) => {
        // Errors are already handled inside runUserDataExport; this catch
        // prevents unhandled rejection if it throws after the route returns.
        logger.error({ err, exportId: exportRow.id }, 'data_export_bg_uncaught');
      });
    });

    res.status(201).json({ exportId: exportRow.id, status: 'queued' });
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// GET /api/me/export/:id
// ---------------------------------------------------------------------------

router.get('/export/:id', apiReadLimiter, async (req, res, next) => {
  try {
    const row = await findOwnExport(req, res);
    if (!row) return;

    res.json(serializeExport(row, req));
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// GET /api/me/export/:id/download
// ---------------------------------------------------------------------------

router.get('/export/:id/download', apiReadLimiter, async (req, res, next) => {
  try {
    const row = await findOwnExport(req, res);
    if (!row) return;

    // Verify signature (AC #6)
    const { exp, sig } = req.query as Record<string, string | undefined>;
    const verifyResult = verifySignedParams(row.id, currentAuth(req).user.id, exp, sig);

    if (!verifyResult.ok) {
      if (verifyResult.reason === 'expired') {
        res.status(410).json({
          error: 'EXPORT_EXPIRED',
          message: 'This export has expired. Request a new one.',
        });
      } else {
        res.status(403).json({ error: 'INVALID_SIGNATURE' });
      }
      return;
    }

    // Also check if the export itself has expired by its own row (AC #7)
    if (row.status !== 'ready' || !row.storageKey) {
      if (row.expiresAt && row.expiresAt < new Date()) {
        res.status(410).json({
          error: 'EXPORT_EXPIRED',
          message: 'This export has expired. Request a new one.',
        });
      } else {
        res.status(409).json({ error: 'Export not ready', status: row.status });
      }
      return;
    }

    // Stream the ZIP
    const filename = `cashflow-export-${new Date(row.requestedAt ?? row.createdAt).toISOString().slice(0, 10)}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (row.byteSize) {
      res.setHeader('Content-Length', String(row.byteSize));
    }

    const stream = openExportStream(row.storageKey);
    stream.on('error', (err) => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to read export file' });
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  } catch (e) {
    next(e);
  }
});

export default router;
