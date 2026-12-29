import type { Transaction } from 'sequelize';
import { Category } from '../models/Category';
import { resolveCategoryIdByName } from './resolveCategoryId';

interface FieldInstance {
  changed(f: string): boolean;
  get(f: string): unknown;
  set(f: string, v: unknown): void;
}

/**
 * Id-authoritative reconciliation of one (string, id) category pair on a model
 * instance, for a beforeSave hook:
 *  - if the id field changed → the id wins; derive the string mirror from the
 *    referenced node's leaf name (null id → null string). Do not re-resolve.
 *  - else if the string field changed → resolve it to a category id by name
 *    (creating a root when nothing has that name). A display path such as
 *    "Food / Groceries" is replaced by the resolved node's own name: budgets and
 *    category totals join on this string, so a stored path drops the row out of
 *    both. Every model save passes through here, so no client can store one.
 *  - else if a string is stored with a null id → fill in the id. Rows written
 *    before ids existed are saved again with the same name, which is no change.
 *  - else → no-op.
 */
export async function reconcileCategoryField(opts: {
  instance: FieldInstance;
  householdId: number;
  strField: string;
  idField: string;
  transaction?: Transaction;
}): Promise<void> {
  const { instance, householdId, strField, idField, transaction } = opts;
  if (instance.changed(idField)) {
    const id = instance.get(idField) as number | null;
    if (id == null) {
      instance.set(strField, null);
      return;
    }
    const node = await Category.findOne({ where: { id, householdId }, transaction });
    instance.set(strField, node ? node.name : null);
    return;
  }
  // `=== null`: a column the query did not load reads as undefined.
  const missingId = instance.get(idField) === null && Boolean(instance.get(strField));
  if (instance.changed(strField) || missingId) {
    const str = instance.get(strField) as string | null;
    const id = await resolveCategoryIdByName(householdId, str, { transaction });
    instance.set(idField, id);
    if (str?.includes('/')) {
      const node = id == null ? null : await Category.findOne({ where: { id, householdId }, transaction });
      instance.set(strField, node?.name ?? null);
    }
  }
}
