/**
 * Data export archive service (issue #302).
 *
 * Builds a ZIP with one JSON file per section of `dataExportManifest.ts`, plus
 * transactions.csv, notes.json, a meta.json manifest and a README.txt.
 *
 * The ZIP is written to `<exportsDir>/<userId>/<exportId>.zip` and the
 * function returns metadata about the file (storage key, byte size).
 *
 * The manifest owns what is exported and to whom: the user's own rows and the
 * ones shared with their household, never another member's private rows.
 */
import fs from 'fs/promises';
import path from 'path';
import { ZipArchive } from 'archiver';
import { createWriteStream, createReadStream } from 'fs';
import { QueryTypes } from 'sequelize';

import { sequelize } from '../models';
import { getExportsDir } from '../config/dataExports';
import { logger } from '../observability/logger';
import { EXPORT_SECTIONS, renderReadme, sectionSql } from './dataExportManifest';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type ExportRow = Record<string, unknown>;

/**
 * Read every section, keyed by file name.
 *
 * One query at a time: an export is a background job, and running its sixty-odd
 * queries at once would take every connection in the pool from live requests.
 *
 * No error swallowing: every table here is a live physical table, so a query
 * against a renamed/dropped one must fail the export (and the integration
 * test) loudly. A previous "tolerate 42P01" guard hid exactly that drift —
 * `subscriptions` and `holding_snapshots` had been folded/renamed and four
 * sections shipped empty in every export with only a warn log.
 */
async function loadSections(
  userId: number,
  householdId: number,
): Promise<Map<string, ExportRow[]>> {
  const rowsByFile = new Map<string, ExportRow[]>();
  for (const section of EXPORT_SECTIONS) {
    const rows = await sequelize.query<ExportRow>(sectionSql(section), {
      type: QueryTypes.SELECT,
      replacements: { userId, householdId },
    });
    rowsByFile.set(section.file, rows);
  }
  return rowsByFile;
}

// ---------------------------------------------------------------------------
// CSV helpers
// ---------------------------------------------------------------------------

function escapeCsv(val: unknown): string {
  if (val == null) return '';
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function rowsToCsv(rows: ExportRow[]): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]);
  const header = headers.join(',');
  const lines = rows.map((r) => headers.map((h) => escapeCsv(r[h])).join(','));
  return [header, ...lines].join('\n');
}

// ---------------------------------------------------------------------------
// Main export function
// ---------------------------------------------------------------------------

export interface ArchiveResult {
  /** Relative path under exportsDir, suitable for storing in `storage_key`. */
  storageKey: string;
  /** Absolute path on disk. */
  absolutePath: string;
  /** Byte size of the ZIP. */
  byteSize: number;
}

export async function buildDataExportArchive(
  userId: number,
  householdId: number,
  exportId: number,
): Promise<ArchiveResult> {
  const exportsDir = getExportsDir();
  const userDir = path.join(exportsDir, String(userId));
  await fs.mkdir(userDir, { recursive: true });

  const filename = `export-${exportId}.zip`;
  const absolutePath = path.join(userDir, filename);
  const storageKey = path.join(String(userId), filename);

  const rowsByFile = await loadSections(userId, householdId);
  const transactions = rowsByFile.get('transactions.json')!;

  // notes = transactions with a non-null notes field
  const notes = transactions.filter((t) => t.notes != null);

  const exportedAt = new Date().toISOString();

  const meta = {
    exportedAt,
    userId,
    householdId,
    // 2: labels.json holds labels; categories moved to categories.json.
    version: 2,
    modelCounts: {
      ...Object.fromEntries(
        EXPORT_SECTIONS.map((s) => [s.countKey, rowsByFile.get(s.file)!.length]),
      ),
      notes: notes.length,
    },
  };

  // Build ZIP.
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(absolutePath);
    const archive = new ZipArchive({ zlib: { level: 6 } });

    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);

    const addJson = (name: string, data: unknown): void => {
      const buf = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
      archive.append(buf, { name });
    };

    addJson('meta.json', meta);
    for (const [file, rows] of rowsByFile) addJson(file, rows);
    addJson('notes.json', notes);

    // transactions.csv — only key columns for spreadsheet portability
    const txCsv = rowsToCsv(
      transactions.map((t) => ({
        id: t.id,
        date: t.date,
        merchant: t.merchant_clean,
        amount: t.amount,
        currency: t.currency,
        category: t.final_category,
        notes: t.notes,
        account_id: t.account_id,
        import_batch: t.import_batch,
      })),
    );
    archive.append(Buffer.from(txCsv, 'utf8'), { name: 'transactions.csv' });
    archive.append(Buffer.from(renderReadme(), 'utf8'), { name: 'README.txt' });

    void archive.finalize();
  });

  const stat = await fs.stat(absolutePath);
  const byteSize = stat.size;

  logger.info(
    { userId, householdId, exportId, byteSize, storageKey },
    'data_export_archive_built',
  );

  return { storageKey, absolutePath, byteSize };
}

/**
 * Delete the physical ZIP file for an export, if it exists.
 * Silently ignores ENOENT (already deleted / never created).
 */
export async function deleteExportFile(storageKey: string): Promise<void> {
  const exportsDir = getExportsDir();
  const absolutePath = path.join(exportsDir, storageKey);
  try {
    await fs.unlink(absolutePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Return a readable stream for an export file.
 */
export function openExportStream(storageKey: string): ReturnType<typeof createReadStream> {
  const exportsDir = getExportsDir();
  const absolutePath = path.join(exportsDir, storageKey);
  return createReadStream(absolutePath);
}
