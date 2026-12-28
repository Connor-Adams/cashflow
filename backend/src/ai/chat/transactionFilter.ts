/**
 * Which transactions a chat tool looks at. The search tool and the bulk edit
 * share this, so a search shows exactly the rows the edit would change.
 */
import type { Request } from 'express';
import { Op, type WhereOptions } from 'sequelize';
import { visibleTransactionWhere } from '../../auth/scope';
import { normalizeCategoryName } from '../../categories/normalizeName';
import { sequelize } from '../../db';
import { addAnd } from '../../util/addAnd';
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

/** Whose data the tools may read. */
export interface ChatScope {
  householdId: number;
  userId: number;
}

/**
 * The scope as the request the shared loaders and src/auth/scope.ts expect. It
 * is always a plain member's: a superadmin's chat stays inside the household.
 */
export function scopeRequest(ctx: ChatScope): Request {
  return {
    auth: {
      user: { id: ctx.userId, globalRole: 'user' },
      household: { id: ctx.householdId },
      role: 'member',
    },
  } as unknown as Request;
}

export function visibleTransactions(ctx: ChatScope): Record<string | symbol, unknown> {
  return visibleTransactionWhere(scopeRequest(ctx)) as Record<string | symbol, unknown>;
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
 * The checked values of a filter. A field it does not know, or a value it cannot
 * use, is an InvalidArgument: dropping one would match more rows than asked.
 */
export function parseFilter(filter: unknown, fields: Record<string, Field>): Record<string, unknown> {
  const f = parseFields(
    givenValues(filter, 'filter'),
    fields,
    (name) => `filter "${name}" is not supported. Use: ${Object.keys(fields).join(', ')}`,
  );
  if (typeof f.date_from === 'string' && typeof f.date_to === 'string' && f.date_from > f.date_to) {
    throw new InvalidArgument('date_from must not be after date_to');
  }
  return f;
}

export function transactionWhere(
  filter: unknown,
  ctx: ChatScope,
  fields: Record<string, Field> = FILTER_FIELDS,
): WhereOptions {
  const f = parseFilter(filter, fields);
  const and: WhereOptions[] = [];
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
  const where = visibleTransactions(ctx);
  // Appended, never assigned: the visibility rule lives under the same key.
  addAnd(where, ...and);
  return where as WhereOptions;
}
