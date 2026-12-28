import { Op, type Transaction as SequelizeTransaction, type WhereOptions } from 'sequelize';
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

export interface PriorImports {
  /** An import of the same file into this account. */
  here: ImportHistory | null;
  /** When there is none here: one into a different account of the household. */
  elsewhere: ImportHistory | null;
}

/**
 * Find finished imports of the same file content.
 *
 * Per account, because one file can hold several: a Wealthsimple activities
 * export is imported once for each. Imports from before the account was recorded
 * have none, and count for every account. Pass a null `accountId` when the file
 * itself picks the account, which makes the same file the same account.
 */
export async function findPriorImports(args: {
  contentHash: string;
  householdId: number | null | undefined;
  accountId: number | null;
  statuses: string[];
}): Promise<PriorImports> {
  const { contentHash, householdId, accountId, statuses } = args;
  const sameFile = {
    contentHash,
    status: { [Op.in]: statuses },
    ...(householdId != null ? { householdId } : {}),
  };
  if (accountId == null) {
    return { here: await ImportHistory.findOne({ where: sameFile }), elsewhere: null };
  }
  const here = await ImportHistory.findOne({
    where: {
      ...sameFile,
      accountId: { [Op.or]: [{ [Op.is]: null }, accountId] },
    } as WhereOptions,
  });
  const elsewhere = here
    ? null
    : await ImportHistory.findOne({
        where: { ...sameFile, accountId: { [Op.ne]: accountId }, rowCount: { [Op.gt]: 0 } },
      });
  return { here, elsewhere };
}

/**
 * The same file in two accounts is usually a wrong pick in the upload form, and
 * nothing else would catch it: dedup only looks inside one account.
 */
export function importedElsewhereWarnings(elsewhere: ImportHistory | null): string[] {
  if (!elsewhere) return [];
  return [
    `This file was also imported into another account on ${elsewhere.startedAt
      .toISOString()
      .slice(0, 10)}. If this is the wrong account, roll this import back.`,
  ];
}
