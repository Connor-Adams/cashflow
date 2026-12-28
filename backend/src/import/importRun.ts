import type { Transaction as SequelizeTransaction } from 'sequelize';
import { Account, ImportHistory } from '../models';

/** Which file is being imported, into what, by whom. */
export interface ImportRunFields {
  fileName: string;
  contentHash: string;
  batchLabel: string;
  startedAt: Date;
  householdId: number | null;
  createdByUserId: number | null;
  /** NULL when one file covers several accounts (a holdings report). */
  accountId: number | null;
  profileId: string | null;
}

/**
 * Start an import inside its ledger transaction and return the ImportHistory
 * row, so that every row the import writes can carry its id. The caller fills in
 * the outcome with `history.update(...)` before the transaction commits;
 * 'in_progress' is therefore never visible outside it.
 *
 * It also takes the account's row lock, which queues a second import into the
 * same account until this one commits. Dedup reads the ledger and then inserts,
 * so two imports running side by side (a sync during an upload) would each miss
 * the other's rows and both insert the same charge. NO KEY UPDATE, not UPDATE:
 * inserting a transaction takes a KEY SHARE lock on its account through the
 * foreign key, and a hand-entered row should not wait for an import. SQLite,
 * which only backs unit tests, ignores the lock.
 */
export async function openImportRun(
  fields: ImportRunFields,
  t: SequelizeTransaction,
): Promise<ImportHistory> {
  if (fields.accountId != null) {
    await Account.findByPk(fields.accountId, {
      attributes: ['id'],
      transaction: t,
      lock: t.LOCK.NO_KEY_UPDATE,
    });
  }
  return ImportHistory.create(
    {
      ...fields,
      filePathSafe: fields.fileName,
      status: 'in_progress',
      rowCount: null,
      errorMessage: null,
      finishedAt: null,
    },
    { transaction: t },
  );
}
