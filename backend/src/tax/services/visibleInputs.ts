import type { Request } from 'express';
import { Op } from 'sequelize';
import { visibleTransactionWhere } from '../../auth/scope';
import { Transaction } from '../../models';
import { sumD, type DecimalLike } from '../util/decimal';

type Line = { inputs: Array<{ source: string; amount: DecimalLike }> };

/** The builders open the source of every fact taken from a transaction with this. */
const TRANSACTION_SOURCE = /^Txn #(\d+)/;

const transactionId = (source: string): number | null => {
  const match = TRANSACTION_SOURCE.exec(source);
  return match ? Number(match[1]) : null;
};

/**
 * A computed return for the caller to read. It covers the entity, whoever's
 * transactions it is made of, and each line lists those by merchant or category
 * and amount. The inputs taken from transactions the caller may not see are
 * folded into one unnamed amount, so every line still adds up.
 */
export async function withVisibleInputs<T extends { lines: unknown }>(
  req: Request,
  result: T,
): Promise<T> {
  const lines = result.lines as Line[];
  const ids = lines.flatMap((l) => l.inputs.map((i) => transactionId(i.source)))
    .filter((id): id is number => id != null);
  if (ids.length === 0) return result;

  const rows = await Transaction.findAll({
    where: { ...visibleTransactionWhere(req), id: { [Op.in]: [...new Set(ids)] } },
    attributes: ['id'],
  });
  const visible = new Set(rows.map((t) => t.id));
  const isHidden = ({ source }: { source: string }) => {
    const id = transactionId(source);
    return id != null && !visible.has(id);
  };

  return {
    ...result,
    lines: lines.map((line) => {
      const hidden = line.inputs.filter(isHidden);
      if (hidden.length === 0) return line;
      const amount = sumD(hidden.map((i) => i.amount)).toFixed(2);
      return {
        ...line,
        inputs: [
          ...line.inputs.filter((i) => !isHidden(i)),
          { source: "Another member's private transactions", amount },
        ],
      };
    }),
  };
}
