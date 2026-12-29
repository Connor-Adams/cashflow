import type { Includeable, WhereOptions } from 'sequelize';
import { Contact, Transaction } from '../models';

/**
 * What a claim is loaded with: its contact, the outlay and the repayment.
 *
 * Claims are the household's, but a transaction behind one may be private to
 * the other member. Pass `visibleTransactionWhere(req)` whenever the rows go
 * back to a member: a transaction outside the scope then loads as null and the
 * claim itself stays. Leave it out only to compute totals, which need the real
 * repayment amount.
 */
export function claimInclude(transactionScope: WhereOptions = {}): Includeable[] {
  const transaction = (as: 'transaction' | 'repaymentTransaction'): Includeable => ({
    model: Transaction,
    as,
    attributes: ['id', 'date', 'merchantClean', 'amount', 'currency'],
    where: transactionScope,
    required: false,
  });
  return [
    { model: Contact, as: 'contact', attributes: ['id', 'name'], required: false },
    transaction('transaction'),
    transaction('repaymentTransaction'),
  ];
}
