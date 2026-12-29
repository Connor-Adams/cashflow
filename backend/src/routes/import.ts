import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Router, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { listImportProfiles } from '../import/csvProfiles';
import { importWsActivityStatement } from '../import/importWsActivityStatement';
import { hashContent } from '../import/fingerprint';
import { PREVIEW_MAX_ROWS } from '../import/previewImport';
import {
  runImport,
  importCsvFile,
  importWsBundleFile,
  importWsHoldingsFile,
  type BundleFileResult,
} from '../import/runImport';
import { parseStatementFile } from '../import/parseStatementFile';
import {
  consumeStatementPreview,
  getStatementPreview,
} from '../import/statementPreviewStore';
import {
  acknowledgementAccepted,
  blockingParseErrors,
  unreconciledAcknowledgementDigest,
  unreconciledStatementError,
} from '../import/reconciliationGate';
import { commitStatementImport } from '../import/commitStatementImport';
import { ENTITY_SYNC_FAILED_WARNING, syncTransactionEntityIds } from '../tax/services/syncTransactionEntityIds';
import {
  executeRollback,
  previewRollback,
  RollbackBlockedError,
} from '../import/rollbackImportBatch';
import { recomputeBatch } from '../import/pdfImportProcessor';
import { sequelize, Account, ImportHistory, PdfImportBatch, PdfImportItem } from '../models';
import { saveVaultObject, deleteVaultObject } from '../storage/vaultStorage';
import { runJobByName } from '../jobs/registry';
import { importUploadLimiter } from './importRateLimit';
import { aiSuggestLimiter } from './aiRateLimit';
import { currentAuth } from '../auth/middleware';
import {
  isSuperadmin,
  visibleAccountWhere,
  visibleImportWhere,
  visibleTransactionWhere,
} from '../auth/scope';
import {
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  recordAudit,
} from '../audit/log';
import {
  aggregateBatchHealth,
  aggregateImportHealth,
} from '../summary/importConfidence';
import type { LogFields } from '../observability/logger';
import { logger } from '../observability/logger';

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 120 },
  fileFilter: (_req, file, cb) => {
    if (!/\.(csv|pdf)$/i.test(file.originalname)) {
      const e = new Error('Only .csv and .pdf files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

const statementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    if (!/\.(csv|ofx|qfx|pdf)$/i.test(file.originalname)) {
      const e = new Error('Only .csv, .ofx, .qfx, and .pdf files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

// Higher per-request file count for the Wealthsimple bundle drop — a full
// 2-year archive across 8 accounts produces ~100+ CSVs. CSV-only filter.
const bundleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 120 },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.csv')) {
      const e = new Error('Only .csv files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

// PDF bundle drop (RBC, CIBC, Questrade, Wealthsimple). PDF-only; 200-file
// limit supports multi-year, multi-account statement archives; bytes are
// saved to vault storage (S3/disk) before responding — no parse-in-request.
const pdfBundleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 200 },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.pdf')) {
      const e = new Error('Only .pdf files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

// Wealthsimple holdings/positions report is always a single CSV (one report
// covers all accounts).  Cap at 5 MB; tight `files: 1` so the route fails
// loudly if the frontend ever tries to multi-attach by mistake.
// The Custom Activity Statement is a single PDF covering every account, so it
// gets its own uploader beside the holdings one rather than joining the
// per-account PDF bundle route.
const activityStatementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.pdf')) {
      const e = new Error('Only .pdf files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

const holdingsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.csv')) {
      const e = new Error('Only .csv files are allowed') as Error & { status?: number };
      e.status = 400;
      cb(e);
      return;
    }
    cb(null, true);
  },
});

const router = Router();

function logImportEvent(
  event: string,
  details: LogFields
): void {
  logger.info(details, `import_${event}`);
}

/**
 * Fire-and-forget kick of the PDF import processor.
 *
 * The batch row is durably created before this runs, so the HTTP response can
 * stay `201` and the processor is retried elsewhere. But a failure to *start*
 * the job must be observable: previously this was `.catch(() => {})`, so a
 * stuck "pending" batch left no trace. We now log `pdf_import_kick_failed` with
 * the `batchId` so the failure is traceable. Returns the promise so callers /
 * tests can await the settled kick. The runner is injectable so unit tests can
 * exercise the failure path without standing up the job registry.
 */
export function kickPdfImportProcessor(
  batchId: string,
  runner: (name: string) => Promise<unknown> = runJobByName
): Promise<unknown> {
  return runner('pdf_import_process').catch((err) => {
    logger.error({ err, batchId }, 'pdf_import_kick_failed');
  });
}

router.get('/profiles', (_req, res) => {
  res.json([
    {
      id: 'auto',
      label: 'Automatic',
      hint: 'Detect from your CSV columns and sample rows (best for raw card exports).',
    },
    ...listImportProfiles(),
  ]);
});

const NO_SUCH_ACCOUNT = 'No account with that id';

/**
 * Whether the caller may import into this account: one of the household's that
 * they can see. The refusal is the same as for an account that does not exist,
 * and comes before the file is compared with what the account already holds.
 */
async function isImportTarget(req: Request, accountId: string | number): Promise<boolean> {
  const id = Number(accountId);
  if (!Number.isInteger(id)) return false;
  const { household } = currentAuth(req);
  return (
    (await Account.count({
      where: { ...visibleAccountWhere(req), id, householdId: household.id },
    })) > 0
  );
}

router.post('/run', async (req, res, next) => {
  try {
    const { user, household } = currentAuth(req);
    const profileId = (req.body as { profileId?: string } | undefined)?.profileId;
    logImportEvent('folder_run_started', {
      profileId: profileId ?? 'auto',
    });
    const result = await runImport({ profileId, householdId: household.id, userId: user.id });
    const importedCount = result.results.filter((row) => {
      if (!row || typeof row !== 'object') return false;
      if ('skipped' in row && row.skipped === true) return false;
      return true;
    }).length;
    const skippedCount = result.results.length - importedCount;
    logImportEvent('folder_run_completed', {
      profileId: profileId ?? 'auto',
      filesSeen: result.results.length,
      filesImported: importedCount,
      filesSkipped: skippedCount,
    });
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.post(
  '/preview',
  importUploadLimiter,
  (req, res, next) => {
    statementUpload.single('file')(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Missing file field "file"' });
        return;
      }
      const accountIdRaw = (req.body as { accountId?: string }).accountId;
      if (accountIdRaw === undefined || accountIdRaw === null || accountIdRaw === '') {
        res.status(400).json({
          error:
            'accountId is required (create an account first, then pick it here)',
        });
        return;
      }
      const accountId = parseInt(String(accountIdRaw), 10);
      if (Number.isNaN(accountId) || accountId < 1) {
        res.status(400).json({ error: 'accountId must be a positive integer' });
        return;
      }
      if (!(await isImportTarget(req, accountId))) {
        res.status(400).json({ error: NO_SUCH_ACCOUNT });
        return;
      }
      const profileId =
        (req.body as { profileId?: string }).profileId ?? 'auto';
      logImportEvent('preview_started', {
        fileName: req.file.originalname,
        accountId,
        profileId,
        fileSizeBytes: req.file.size,
      });

      const result = await parseStatementFile({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        profileId,
        accountId,
        householdId: currentAuth(req).household.id,
      });
      if ('error' in result) {
        res.status(400).json({ error: result.error });
        return;
      }
      const preview = result;
      logImportEvent('preview_completed', {
        fileName: req.file.originalname,
        accountId,
        profileId,
        usedProfileId: preview.usedProfileId,
        profileInferred: preview.profileInferred,
        rowCount: preview.rows?.length ?? 0,
      });
      res.json({ ...preview, previewRowLimit: PREVIEW_MAX_ROWS });
    } catch (e) {
      next(e);
    }
  }
);

router.post('/commit', async (req, res, next) => {
  try {
    const previewToken = String((req.body as { previewToken?: string })?.previewToken ?? '').trim();
    if (!previewToken) {
      res.status(400).json({ error: 'previewToken is required' });
      return;
    }
    // Peek, don't consume, until the reconciliation gate has had its say.
    // A refused commit leaves the preview alive so the user can look at the
    // discrepancy and re-submit the SAME token with the acknowledgement digest
    // it handed back — a consume-first refusal would force a full re-upload.
    const peeked = getStatementPreview(previewToken);
    if (!peeked) {
      res.status(404).json({ error: 'Preview expired or not found. Preview the file again.' });
      return;
    }
    const blocking = blockingParseErrors(peeked.parseErrors);

    // The override is NOT a client-supplied flag. It is an acknowledgement of
    // one specific refusal: the digest below is derived server-side from this
    // preview token plus these blocking errors, is returned only with the 422,
    // and is the only value that opens the gate. A bare `true`, a truthy
    // string, a stale digest, or a digest minted for another upload all fail —
    // so the boolean that actually guards the import is computed from server
    // state, never read off the request body.
    let acceptUnreconciled = false;
    if (blocking.length > 0) {
      const acknowledgement = unreconciledAcknowledgementDigest(previewToken, blocking);
      acceptUnreconciled = acknowledgementAccepted(
        acknowledgement,
        (req.body as { acceptUnreconciled?: unknown })?.acceptUnreconciled,
      );
      if (!acceptUnreconciled) {
        const err = unreconciledStatementError(peeked.fileName, blocking);
        logImportEvent('commit_refused_unreconciled', {
          file: peeked.fileName,
          accountId: peeked.accountId,
          blockingErrors: blocking.map((e) => e.message),
        });
        res.status(err.status).json({
          error: err.message,
          code: err.code,
          blockingErrors: blocking,
          previewToken,
          acknowledgement,
        });
        return;
      }
    }

    const preview = consumeStatementPreview(previewToken);
    if (!preview) {
      res.status(404).json({ error: 'Preview expired or not found. Preview the file again.' });
      return;
    }
    const { user, household } = currentAuth(req);
    if (preview.accountId == null) {
      res.status(400).json({ error: 'Preview is missing accountId' });
      return;
    }
    if (household.id == null) {
      res.status(401).json({ error: 'Missing household' });
      return;
    }
    const result = await commitStatementImport(preview, user.id, household.id, {
      acceptUnreconciled,
    });
    await recordAudit({
      req,
      action: AUDIT_ACTIONS.ImportCommitted,
      entityType: AUDIT_ENTITY_TYPES.Import,
      entityId: null,
      summary: `Imported ${result.inserted} row(s) from ${result.file}`,
      metadata: {
        file: result.file,
        batchLabel: result.batchLabel,
        inserted: result.inserted,
        insertedTransactions: result.insertedTransactions,
        insertedInvestmentActivities: result.insertedInvestmentActivities,
        insertedHoldings: result.insertedHoldings,
        skippedDuplicates: result.skippedDuplicates,
        rowErrors: result.rowErrors,
        parseErrors: result.parseErrors,
        acceptedUnreconciled: result.acceptedUnreconciled,
        usedParser: result.usedParser,
        usedProfileId: result.usedProfileId,
      },
    });
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.post(
  '/upload',
  importUploadLimiter,
  (req, res, next) => {
    // Multer's Request type can disagree with root @types/express (nested deps); runtime is correct.
    csvUpload.single('file')(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Missing file field "file"' });
        return;
      }
      const accountId = (req.body as { accountId?: string }).accountId;
      if (accountId === undefined || accountId === null || accountId === '') {
        res.status(400).json({
          error:
            'accountId is required (create an account first, then pick it here)',
        });
        return;
      }
      if (!(await isImportTarget(req, accountId))) {
        res.status(400).json({ error: NO_SUCH_ACCOUNT });
        return;
      }
      const batchLabel =
        (req.body as { batchLabel?: string }).batchLabel &&
        String((req.body as { batchLabel?: string }).batchLabel).trim()
          ? String((req.body as { batchLabel?: string }).batchLabel).trim()
          : null;
      const profileId =
        (req.body as { profileId?: string }).profileId ?? 'auto';
      logImportEvent('upload_started', {
        fileName: req.file.originalname,
        accountId: parseInt(String(accountId), 10),
        batchLabel,
        profileId,
        fileSizeBytes: req.file.size,
      });

      const { user, household } = currentAuth(req);
      const result = await importCsvFile({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        accountId,
        batchLabel,
        profileId,
        householdId: household.id,
        userId: user.id,
      });
      logImportEvent('upload_completed', {
        fileName: req.file.originalname,
        accountId: parseInt(String(accountId), 10),
        batchLabel,
        profileId,
        usedProfileId:
          result && typeof result === 'object' ? result.usedProfileId : undefined,
        profileInferred:
          result && typeof result === 'object' ? result.profileInferred : undefined,
        inserted: result && typeof result === 'object' ? result.inserted : undefined,
        skipped:
          result && typeof result === 'object' ? (result as Record<string, unknown>).skipped : undefined,
        reason: result && typeof result === 'object' ? (result as Record<string, unknown>).reason : undefined,
      });
      res.json(result);
    } catch (e) {
      next(e);
    }
  }
);

router.post(
  '/upload-many',
  importUploadLimiter,
  (req, res, next) => {
    csvUpload.array('files', 120)(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        res.status(400).json({ error: 'Missing files field "files"' });
        return;
      }
      const accountId = (req.body as { accountId?: string }).accountId;
      if (accountId === undefined || accountId === null || accountId === '') {
        res.status(400).json({
          error:
            'accountId is required (create an account first, then pick it here)',
        });
        return;
      }
      if (!(await isImportTarget(req, accountId))) {
        res.status(400).json({ error: NO_SUCH_ACCOUNT });
        return;
      }
      const batchLabel =
        (req.body as { batchLabel?: string }).batchLabel &&
        String((req.body as { batchLabel?: string }).batchLabel).trim()
          ? String((req.body as { batchLabel?: string }).batchLabel).trim()
          : null;
      const profileId =
        (req.body as { profileId?: string }).profileId ?? 'auto';
      const { user, household } = currentAuth(req);

      logImportEvent('multi_upload_started', {
        fileCount: files.length,
        accountId: parseInt(String(accountId), 10),
        batchLabel,
        profileId,
        totalSizeBytes: files.reduce((sum, file) => sum + file.size, 0),
      });

      // Per-file try/catch so a single throw (DB constraint, parser
      // crash, etc.) never kills the whole batch response. Every file
      // gets a result row; the frontend's per-file table depends on
      // the full results array for partial-failure visibility.
      const results: unknown[] = [];
      for (const file of files) {
        try {
          const result = await importCsvFile({
            buffer: file.buffer,
            fileName: file.originalname,
            accountId,
            batchLabel,
            profileId,
            householdId: household.id,
            userId: user.id,
          });
          results.push(result);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          logImportEvent('multi_upload_file_failed', {
            file: file.originalname,
            error: message,
          });
          results.push({
            file: file.originalname,
            skipped: true,
            reason: 'error',
            error: message,
          });
        }
      }

      logImportEvent('multi_upload_completed', {
        fileCount: files.length,
        accountId: parseInt(String(accountId), 10),
        batchLabel,
        profileId,
        importedFiles: results.filter((row) => {
          if (!row || typeof row !== 'object') return false;
          if ('skipped' in row && row.skipped === true) return false;
          return true;
        }).length,
      });

      res.json({ results });
    } catch (e) {
      next(e);
    }
  }
);

router.post(
  '/upload-bundle',
  importUploadLimiter,
  (req, res, next) => {
    bundleUpload.array('files', 120)(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        res.status(400).json({ error: 'Missing files field "files"' });
        return;
      }
      const { user, household } = currentAuth(req);
      logImportEvent('bundle_started', {
        fileCount: files.length,
        totalSizeBytes: files.reduce((sum, file) => sum + file.size, 0),
      });

      // Per-file try/catch so a single throw (e.g. a DB constraint
      // violation that bubbled past the savepoint, an unexpected parser
      // error) never kills the whole bundle response. Every file gets a
      // result row; the response always includes the full `results`
      // array, which the frontend's per-file table relies on for
      // visibility into partial failures.
      const results: BundleFileResult[] = [];
      for (const file of files) {
        try {
          const result = await importWsBundleFile({
            buffer: file.buffer,
            fileName: file.originalname,
            householdId: household.id,
            userId: user.id,
          });
          results.push(result);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          logImportEvent('bundle_file_failed', {
            file: file.originalname,
            error: message,
          });
          results.push({
            file: file.originalname,
            wsid: null,
            accountId: null,
            accountName: null,
            accountCreated: false,
            inserted: 0,
            insertedTransactions: 0,
            insertedInvestmentActivities: 0,
            skippedDuplicates: 0,
            rowErrors: 0,
            parseErrors: [],
            warnings: [],
            error: message,
          });
        }
      }

      // Re-assert txn.entity_id == account.entity_id across the whole bundle.
      // The per-row inheritance hook handles new rows, but a corp account that
      // only gets linked mid-bundle (linkWsAccountToCorpEntity) leaves earlier
      // rows on the personal default — this heals them. Best-effort: a repair
      // failure must not fail the user's import — but it must be visible, so
      // the warning rides on every file result.
      try {
        await syncTransactionEntityIds(household.id);
      } catch (e) {
        logImportEvent('bundle_entity_sync_failed', {
          error: e instanceof Error ? e.message : String(e),
        });
        for (const r of results) r.warnings.push(ENTITY_SYNC_FAILED_WARNING);
      }

      const accountsCreated = results.filter((r) => r.accountCreated).length;
      const filesImported = results.filter((r) => !r.error).length;
      logImportEvent('bundle_completed', {
        fileCount: files.length,
        filesImported,
        accountsCreated,
      });

      res.json({ results });
    } catch (e) {
      next(e);
    }
  },
);

const pdfBundleHandler = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Missing files field "files"' });
      return;
    }
    const { user, household } = currentAuth(req);
    logImportEvent('pdf_bundle_started', {
      fileCount: files.length,
      totalSizeBytes: files.reduce((sum, file) => sum + file.size, 0),
    });

    // Phase 1: save all bytes to vault storage BEFORE touching the DB.
    // If any save fails, clean up the already-saved ones and rethrow so
    // next(e) handles it — no batch or item rows are created.
    type SavedFile = { put: Awaited<ReturnType<typeof saveVaultObject>>; fileName: string };
    const saved: SavedFile[] = [];
    try {
      for (const file of files) {
        const ext = path.extname(file.originalname || '') || '';
        const safeExt = /^\.[a-zA-Z0-9]{1,8}$/.test(ext) ? ext : '.pdf';
        const stored = `${randomUUID()}${safeExt}`;
        const put = await saveVaultObject(stored, {
          buffer: file.buffer, contentType: file.mimetype || 'application/pdf',
          originalName: file.originalname || stored,
        });
        saved.push({
          put,
          fileName: path.basename(file.originalname || stored).replace(/[\\/]/g, ''),
        });
      }
    } catch (saveErr) {
      // Best-effort cleanup of already-saved bytes, then rethrow.
      await Promise.all(
        saved.map(({ put }) => deleteVaultObject(put.storedFilename).catch(() => {}))
      );
      throw saveErr;
    }

    // Phase 2: create the batch + all items in a single DB transaction so
    // either all rows land or none do. total is set from files.length which
    // is known before the transaction, so it will always equal the item count.
    const batch = await sequelize.transaction(async (t) => {
      const b = await PdfImportBatch.create({
        id: randomUUID(), householdId: household.id, userId: user.id,
        status: 'pending', total: files.length, processed: 0, succeeded: 0, failed: 0,
      }, { transaction: t });
      for (const { put, fileName } of saved) {
        await PdfImportItem.create({
          id: randomUUID(), batchId: b.id,
          fileName,
          storedFilename: put.storedFilename, storageKind: put.storageKind,
          encryptionAlgorithm: put.encryptionAlgorithm, status: 'pending',
        }, { transaction: t });
      }
      return b;
    });

    // Phase 3: kick the processor and respond.
    void kickPdfImportProcessor(batch.id);
    logImportEvent('pdf_bundle_queued', { batchId: batch.id, total: files.length });
    res.status(201).json({ batchId: batch.id, total: files.length });
  } catch (e) {
    next(e);
  }
};

const pdfBundleMulter = (req: Request, res: Response, next: NextFunction) => {
  pdfBundleUpload.array('files', 200)(req as never, res as never, (err: unknown) => {
    if (err) {
      next(err);
      return;
    }
    next();
  });
};

router.post('/upload-pdf-bundle', importUploadLimiter, pdfBundleMulter, pdfBundleHandler);

/** A batch lists file and account names, so it belongs to whoever uploaded it. */
function pdfBatchWhere(req: Request): { householdId: number; userId?: number } {
  const { user, household } = currentAuth(req);
  return { householdId: household.id, ...(isSuperadmin(req) ? {} : { userId: user.id }) };
}

/**
 * GET /api/import/pdf-batch/:id
 *
 * Progress endpoint for an async PDF-bundle import batch. Returns the batch
 * status + per-item counts so the frontend can poll progress without polling
 * the DB directly. Scoped to the authenticated household — a batch belonging
 * to another household returns 404, not 200, to prevent cross-household leaks.
 */
router.get('/pdf-batch/:id', async (req, res, next) => {
  try {
    const batch = await PdfImportBatch.findOne({
      where: { ...pdfBatchWhere(req), id: req.params.id },
    });
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    const items = await PdfImportItem.findAll({
      where: { batchId: batch.id }, order: [['created_at', 'ASC']],
    });
    const pending = batch.total - batch.processed;
    const estimatedRemainingMs =
      batch.startedAt && batch.processed > 0 && pending > 0
        ? Math.round((Date.now() - new Date(batch.startedAt).getTime()) / batch.processed * pending)
        : null;
    res.json({
      id: batch.id, status: batch.status, total: batch.total,
      processed: batch.processed, succeeded: batch.succeeded, failed: batch.failed,
      skipped: batch.skipped, startedAt: batch.startedAt, estimatedRemainingMs,
      items: items.map((i) => {
        const r = (i.resultJson ?? {}) as Record<string, number | string | string[] | undefined>;
        return {
          fileName: i.fileName, status: i.status, accountName: r.accountName ?? null,
          insertedTransactions: r.insertedTransactions ?? 0,
          insertedInvestmentActivities: r.insertedInvestmentActivities ?? 0,
          insertedHoldings: r.insertedHoldings ?? 0,
          skippedDuplicates: r.skippedDuplicates ?? 0,
          warnings: Array.isArray(r.warnings) ? r.warnings : [],
          reason: i.reason ?? null, error: i.error ?? null,
        };
      }),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/import/pdf-batches
 *
 * Lists the 20 most recent PDF import batches for the authenticated household,
 * newest first. Used by the imports history page and the polling badge.
 */
router.get('/pdf-batches', async (req, res, next) => {
  try {
    const batches = await PdfImportBatch.findAll({
      where: pdfBatchWhere(req), order: [['created_at', 'DESC']], limit: 20,
    });
    res.json(batches.map((b) => ({
      id: b.id, status: b.status, total: b.total, processed: b.processed,
      succeeded: b.succeeded, failed: b.failed, skipped: b.skipped,
      createdAt: b.createdAt, startedAt: b.startedAt,
    })));
  } catch (e) { next(e); }
});

/**
 * POST /api/import/pdf-batch/:id/retry
 *
 * Re-queues all failed items in a batch back to pending and fires the
 * processor. Household-scoped: cross-household access returns 404.
 */
router.post('/pdf-batch/:id/retry', async (req, res, next) => {
  try {
    const batch = await PdfImportBatch.findOne({ where: { ...pdfBatchWhere(req), id: req.params.id } });
    if (!batch) { res.status(404).json({ error: 'Batch not found' }); return; }
    const [n] = await PdfImportItem.update(
      { status: 'pending', error: null, reason: null },
      { where: { batchId: batch.id, status: 'failed' } },
    );
    if (n > 0) { await recomputeBatch(batch.id); }
    void runJobByName('pdf_import_process').catch((err) => { logger.warn({ err }, 'pdf_import_retry_refire_failed'); });
    const updated = n > 0 ? await PdfImportBatch.findByPk(batch.id) : batch;
    res.json({ id: batch.id, retried: n, status: updated?.status ?? batch.status });
  } catch (e) { next(e); }
});

/**
 * Upload Wealthsimple's Custom Activity Statement.
 *
 * The sibling of `/upload-holdings`: both take one file covering EVERY
 * account, where the rest of the import surface resolves one account per file.
 * Holdings carry positions; this carries the buys, sells, dividends and
 * interest that ACB, capital gains and investment income are computed from.
 *
 * The response is per-account because one upload can partly succeed — an
 * account the household does not have is reported `unmatched` while its
 * siblings import.
 */
router.post(
  '/upload-activity-statement',
  importUploadLimiter,
  (req, res, next) => {
    activityStatementUpload.single('file')(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Missing file field "file"' });
        return;
      }
      const { user, household } = currentAuth(req);
      logImportEvent('activity_statement_started', {
        fileName: req.file.originalname,
        fileSizeBytes: req.file.size,
      });

      /* eslint-disable @typescript-eslint/no-require-imports */
      const { extractPdfLines } = require('../import/pdf/extractLines');
      /* eslint-enable @typescript-eslint/no-require-imports */
      const result = await importWsActivityStatement({
        lines: await extractPdfLines(req.file.buffer),
        fileName: req.file.originalname,
        contentHash: hashContent(req.file.buffer),
        householdId: household.id,
        userId: user.id,
      });

      logImportEvent('activity_statement_completed', {
        fileName: req.file.originalname,
        accounts: result.accounts.length,
        inserted: result.accounts.reduce((sum, a) => sum + a.insertedActivities, 0),
        unmatched: result.accounts.filter((a) => a.unmatched).length,
        parseErrors: result.parseErrors.length,
      });

      res.json(result);
    } catch (e) {
      next(e);
    }
  }
);

router.post(
  '/upload-holdings',
  importUploadLimiter,
  (req, res, next) => {
    holdingsUpload.single('file')(req as never, res as never, (err: unknown) => {
      if (err) {
        next(err);
        return;
      }
      next();
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'Missing file field "file"' });
        return;
      }
      const { user, household } = currentAuth(req);
      logImportEvent('holdings_started', {
        fileName: req.file.originalname,
        fileSizeBytes: req.file.size,
      });

      const result = await importWsHoldingsFile({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        householdId: household.id,
        userId: user.id,
      });

      logImportEvent('holdings_completed', {
        fileName: req.file.originalname,
        statementDate: result.statementDate,
        totalRows: result.totalRows,
        inserted: result.inserted,
        updated: result.updated,
        skippedUnknownAccount: result.skippedUnknownAccount,
        accountsAffected: result.accountsAffected,
        errors: result.errors.length,
      });

      res.json(result);
    } catch (e) {
      next(e);
    }
  },
);

router.get('/history', async (req, res, next) => {
  try {
    const rows = await ImportHistory.findAll({
      where: visibleImportWhere(req),
      order: [['startedAt', 'DESC']],
      limit: 50,
    });
    // Enrich each ImportHistory row with per-batch confidence counts (#214)
    // so the history table can render clean / needs-review badges without a
    // second round-trip per batch. A single grouped query over
    // `import_batch + import_confidence` keeps this O(rows-in-scope).
    const batchLabels = rows.map((r) => r.batchLabel).filter(Boolean);
    const batchHealth = await aggregateBatchHealth({
      householdScope: visibleTransactionWhere(req),
      currency: null,
      batchLabels,
    });
    const enriched = rows.map((row) => enrichBatchRow(row, batchHealth));
    res.json(enriched);
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/import/batches?limit=100&offset=0
 *
 * Import batch manager list (#231). Returns ImportHistory rows for the active
 * household, enriched with per-batch confidence counts and ordered most
 * recent first. Supports paging beyond the 50-row /api/import/history cap so
 * the batch manager can scroll history end-to-end.
 *
 * Each row also exposes the structured account / profile / count fields
 * captured at import time (NULL on legacy rows).
 *
 * Rate-limited with aiSuggestLimiter so an unauthenticated abuse path can't
 * tag a (otherwise auth'd) household with cheap DB hits. CodeQL flags any
 * unrate-limited authenticated DB route as high severity.
 */
router.get('/batches', aiSuggestLimiter, async (req, res, next) => {
  try {
    const limit = clampInt(req.query.limit, 50, 1, 200);
    const offset = clampInt(req.query.offset, 0, 0, 10_000);
    const total = await ImportHistory.count({ where: visibleImportWhere(req) });
    const rows = await ImportHistory.findAll({
      where: visibleImportWhere(req),
      order: [['startedAt', 'DESC']],
      limit,
      offset,
    });
    const batchLabels = rows.map((r) => r.batchLabel).filter(Boolean);
    const batchHealth = await aggregateBatchHealth({
      householdScope: visibleTransactionWhere(req),
      currency: null,
      batchLabels,
    });
    const enriched = rows.map((row) => enrichBatchRow(row, batchHealth));
    res.json({ total, limit, offset, batches: enriched });
  } catch (e) {
    next(e);
  }
});

const BAD_BATCH_ID = 'Batch id must be a positive integer';

/** An ImportHistory id from the URL, or null when it is not a positive integer. */
function parseBatchId(raw: unknown): number | null {
  const id = parseInt(String(raw), 10);
  return Number.isFinite(id) && id >= 1 ? id : null;
}

/**
 * GET /api/import/batches/:id
 *
 * Batch detail endpoint (#231). Returns the full ImportHistory row, account
 * snapshot, profile id, per-stage counts, and confidence breakdown so the
 * frontend doesn't have to find-by-label inside the paginated list.
 *
 * Rate-limited like /batches above — same CodeQL guidance.
 */
router.get('/batches/:id', aiSuggestLimiter, async (req, res, next) => {
  try {
    const id = parseBatchId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: BAD_BATCH_ID });
      return;
    }
    const row = await ImportHistory.findOne({
      where: { ...visibleImportWhere(req), id },
    });
    if (!row) {
      res.status(404).json({ error: 'Batch not found' });
      return;
    }
    const batchHealth = await aggregateBatchHealth({
      householdScope: visibleTransactionWhere(req),
      currency: null,
      batchLabels: [row.batchLabel],
    });
    const account = row.accountId
      ? await Account.findOne({
          where: { ...visibleAccountWhere(req), id: row.accountId },
          attributes: ['id', 'name', 'shortCode', 'accountType'],
        })
      : null;
    const enriched = enrichBatchRow(row, batchHealth);
    enriched.account = account
      ? {
          id: account.id,
          name: account.name,
          shortCode: account.shortCode,
          accountType: account.accountType,
        }
      : null;
    res.json(enriched);
  } catch (e) {
    next(e);
  }
});

type EnrichedBatch = Record<string, unknown> & {
  cleanCount: number;
  needsReviewCount: number;
  unknownCount: number;
  account?: {
    id: number;
    name: string;
    shortCode: string | null;
    accountType: string;
  } | null;
};

/**
 * Shared enrichment: ImportHistory.toJSON() + per-batch confidence counts.
 * Used by /history, /batches, and /batches/:id so the wire shape stays
 * uniform.
 */
function enrichBatchRow(
  row: ImportHistory,
  batchHealth: Map<string, { clean: number; needsReview: number; unknown: number }>,
): EnrichedBatch {
  const json = row.toJSON() as Record<string, unknown>;
  const health = batchHealth.get(row.batchLabel);
  json.cleanCount = health?.clean ?? 0;
  json.needsReviewCount = health?.needsReview ?? 0;
  json.unknownCount = health?.unknown ?? 0;
  return json as EnrichedBatch;
}

function clampInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

/**
 * GET /api/import/health?currency=CAD
 *
 * Aggregate import-confidence health for the active household (#214). Returns
 * the count of 'clean', 'needs_review', and legacy 'unknown' transactions, the
 * clean-percent ratio, and per-flag counts. Drives the ImportHealthTile on
 * the dashboard.
 */
router.get('/health', async (req, res, next) => {
  try {
    const currency = normalizeImportHealthCurrency(req.query.currency);
    const result = await aggregateImportHealth({
      householdScope: visibleTransactionWhere(req),
      currency,
    });
    res.json(result);
  } catch (e) {
    next(e);
  }
});

function normalizeImportHealthCurrency(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim().toUpperCase().slice(0, 3);
  return /^[A-Z]{3}$/.test(s) ? s : null;
}

/**
 * GET /api/import/batches/:id/rollback-preview
 *
 * Returns the impact of rolling back a single import (#233): affected
 * transaction count, dependent-record counts, a small sample, and a list of
 * blockers explaining why the rollback is unsafe (if any). The frontend
 * confirmation dialog renders this payload before the user clicks Rollback.
 *
 * Addressed by ImportHistory id, never by batch label: two imports in one month
 * can share a label.
 *
 * Rate-limited via `importUploadLimiter` (same per-IP bucket the other
 * destructive import routes use) so an authenticated user cannot abuse this
 * read endpoint to fingerprint batch contents at scale. CodeQL flags any
 * authenticated route with DB reads scoped by user input as needing a limit.
 */
router.get('/batches/:id/rollback-preview', importUploadLimiter, async (req, res, next) => {
  try {
    const importHistoryId = parseBatchId(req.params.id);
    if (importHistoryId == null) {
      res.status(400).json({ error: BAD_BATCH_ID });
      return;
    }
    const impact = await previewRollback({
      importHistoryId,
      householdScope: visibleImportWhere(req),
      transactionScope: visibleTransactionWhere(req),
    });
    res.json(impact);
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/import/batches/:id/rollback
 *
 * Executes the rollback: deletes the import's transactions + dependent
 * records, flips the ImportHistory row to status='rolled_back', and stamps
 * `rolled_back_at` / `rolled_back_by_user_id` for the audit trail (#233).
 *
 * Responds 409 with the blocker payload if the rollback is blocked. The
 * service re-validates blockers inside its own SQL transaction so a racing
 * edit between preview and execute cannot create a dependent row we would
 * silently destroy.
 *
 * Rate-limited via `importUploadLimiter` — destructive route on
 * authenticated DB writes, exactly the shape CodeQL flags as needing a limit.
 */
router.post('/batches/:id/rollback', importUploadLimiter, async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const importHistoryId = parseBatchId(req.params.id);
    if (importHistoryId == null) {
      res.status(400).json({ error: BAD_BATCH_ID });
      return;
    }
    logImportEvent('rollback_started', { importHistoryId, userId: user.id });
    const result = await executeRollback({
      importHistoryId,
      householdScope: visibleImportWhere(req),
      transactionScope: visibleTransactionWhere(req),
      userId: user.id,
    });
    logImportEvent('rollback_completed', {
      importHistoryId,
      batchLabel: result.batchLabel,
      userId: user.id,
      deletedTransactions: result.deletedTransactions,
      deletedReceipts: result.deletedReceipts,
      deletedAiSuggestions: result.deletedAiSuggestions,
    });
    res.json(result);
  } catch (e) {
    if (e instanceof RollbackBlockedError) {
      res.status(409).json({
        error: 'rollback_blocked',
        importHistoryId: e.importHistoryId,
        batchLabel: e.batchLabel,
        blockers: e.blockers,
      });
      return;
    }
    next(e);
  }
});

export default router;
