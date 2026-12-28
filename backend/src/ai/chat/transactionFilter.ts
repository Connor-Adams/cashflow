/**
 * Which transactions a chat tool looks at. The search tool and the bulk edit
 * share this, so a search shows exactly the rows the edit would change.
 */
import { Op, type WhereOptions } from 'sequelize';
import { normalizeCategoryName } from '../../categories/normalizeName';
import { sequelize } from '../../db';
import { caseInsensitiveLikeOp } from './_common';
import {
  InvalidArgument,
  categoryName,
  date,
  decimal,
  flag,
  givenValues,
  parseFields,
  splitType,
  text,
  wholeNumber,
  type Field,
} from './fields';

/** Mirrors visibleTransactionWhere in src/auth/scope.ts, for code without a request. */
export function visibleTransactions(ctx: { householdId: number; userId: number }): Record<string | symbol, unknown> {
  return {
    householdId: ctx.householdId,
    [Op.or]: [{ visibility: 'shared' }, { createdByUserId: ctx.userId }],
  };
}

const SIGNED = 'Amounts are signed: money spent is negative, so "over 100" is max_amount -100.';

export const PERIOD_FIELDS: Record<string, Field> = {
  currency: text(3, 'Three-letter code, for example CAD.'),
  date_from: date('inclusive'),
  date_to: date('inclusive'),
};

export const FILTER_FIELDS: Record<string, Field> = {
  merchant_pattern: text(
    512,
    'Case-insensitive substring applied to merchant_clean. Call the tool multiple times if you need alternation (`grocer` then `loblaws`).',
  ),
  category: categoryName(),
  ...PERIOD_FIELDS,
  account_id: wholeNumber(),
  split_type: splitType('is_business'),
  is_business: flag('Only business expenses (true) or only personal ones (false).'),
  review_flag: flag(),
  min_amount: decimal(SIGNED),
  max_amount: decimal(SIGNED),
};

/**
 * The WHERE clause for a filter. A field it does not know, or a value it cannot
 * use, is an InvalidArgument: dropping one would match more rows than asked.
 */
export function transactionWhere(
  filter: unknown,
  ctx: { householdId: number; userId: number },
  fields: Record<string, Field> = FILTER_FIELDS,
): WhereOptions {
  const f = parseFields(
    givenValues(filter, 'filter'),
    fields,
    (name) => `filter "${name}" is not supported. Use: ${Object.keys(fields).join(', ')}`,
  );
  if (typeof f.date_from === 'string' && typeof f.date_to === 'string' && f.date_from > f.date_to) {
    throw new InvalidArgument('date_from must not be after date_to');
  }
  const and: unknown[] = [];
  if (f.merchant_pattern != null) {
    and.push({ merchantClean: { [caseInsensitiveLikeOp()]: `%${f.merchant_pattern as string}%` } });
  }
  if (f.category != null) {
    and.push(
      sequelize.where(
        sequelize.fn('lower', sequelize.col('final_category')),
        normalizeCategoryName(f.category as string),
      ),
    );
  }
  if (f.currency != null) and.push({ currency: (f.currency as string).toUpperCase() });
  if (f.date_from != null) and.push({ date: { [Op.gte]: f.date_from } });
  if (f.date_to != null) and.push({ date: { [Op.lte]: f.date_to } });
  if (f.account_id != null) and.push({ accountId: f.account_id });
  if (f.split_type != null) and.push({ finalSplitType: f.split_type });
  if (f.is_business != null) and.push({ finalBusiness: f.is_business });
  if (f.review_flag != null) and.push({ reviewFlag: f.review_flag });
  if (f.min_amount != null) and.push({ amount: { [Op.gte]: f.min_amount } });
  if (f.max_amount != null) and.push({ amount: { [Op.lte]: f.max_amount } });
  return { ...visibleTransactions(ctx), [Op.and]: and } as WhereOptions;
}
