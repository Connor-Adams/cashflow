import { Op, type WhereOptions } from 'sequelize';
import { MONEY_OWED_ROLES } from './classifyTransactionFlow';

/**
 * SQL form of the person-tag half of `isNonSpend`, negated: leaves out loans and
 * repayments. The null case is spelled out because NOT IN drops null rows. It
 * holds an OR of its own, so AND it on (`addAnd`); never spread it into a scope.
 */
export const NOT_MONEY_OWED: WhereOptions = {
  [Op.or]: [
    { counterpartyRole: null },
    { counterpartyRole: { [Op.notIn]: Array.from(MONEY_OWED_ROLES) } },
  ],
};
