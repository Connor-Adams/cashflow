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
  /** Leave out for a run over the whole file. */
  rowScope?: 'repeats';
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

/** How many of its file's rows an import accounted for, stored or already there. */
export function rowsSeen(run: ImportHistory): number {
  return (run.rowCount ?? 0) + (run.skippedDuplicateCount ?? 0);
}

export interface PriorImports {
  /** The import of the same file into this account that got the most out of it. */
  here: ImportHistory | null;
  /** When there is none here: one into a different account of the household. */
  elsewhere: ImportHistory | null;
  /**
   * How many repeat charges an import of this file into this account can have
   * dropped: the rows the old importer skipped. Zero once any run here has kept
   * them, because a repeat missing after that was deleted by the user.
   */
  droppableRepeats: number;
}

/**
 * Find finished imports of the same file content.
 *
 * Per account, because one file can hold several: a Wealthsimple activities
 * export is imported once for each. Imports from before the account was recorded
 * have none, and count for every account. Pass a null `accountId` when the file
 * itself picks the account, which makes the same file the same account.
 *
 * A run that only added dropped repeats is not an import of the file: once the
 * full one is rolled back, the file has to be importable again.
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
  const runs = await ImportHistory.findAll({
    where: {
      ...sameFile,
      ...(accountId != null ? { accountId: { [Op.or]: [{ [Op.is]: null }, accountId] } } : {}),
    } as WhereOptions,
    order: [['id', 'ASC']],
  });
  // One that stored something comes first: the rest only met rows already there.
  const [here = null] = runs
    .filter((run) => run.rowScope !== 'repeats')
    .sort((a, b) =>
      Number((b.rowCount ?? 0) > 0) - Number((a.rowCount ?? 0) > 0) || rowsSeen(b) - rowsSeen(a));
  const droppableRepeats = runs.some((run) => run.rowScope != null)
    ? 0
    : Math.max(0, ...runs.map((run) => run.skippedDuplicateCount ?? 0));
  if (accountId == null) return { here, elsewhere: null, droppableRepeats };
  const elsewhere = here
    ? null
    : await ImportHistory.findOne({
        where: { ...sameFile, accountId: { [Op.ne]: accountId }, rowCount: { [Op.gt]: 0 } },
      });
  return { here, elsewhere, droppableRepeats };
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
