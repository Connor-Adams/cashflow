import type { Decimal } from '../util/decimal';
import { Carryforward, sequelize } from '../../models';
import type { CarryforwardKind } from '../../models/Carryforward';

/** Closing balances by kind; a kind left out is not written. */
export type ClosingBalances = Partial<Record<CarryforwardKind, Decimal>>;

/**
 * Store year-end balances for the next year's return to open on.
 *
 * Only the explicit roll of the entity's REAL return may call this. Scenarios
 * and projections compute their balances and carry them in memory: these rows
 * hold one value per entity, kind and year, so writing a what-if's balances
 * replaced the real ones for good.
 */
export async function persistCarryforwards(
  entityId: number,
  asOfYear: number,
  balances: ClosingBalances,
): Promise<void> {
  // One transaction, so a failure cannot leave half a year rolled.
  await sequelize.transaction(async (transaction) => {
    for (const [kind, amount] of Object.entries(balances)) {
      await Carryforward.upsert({
        entityId, kind, asOfYear, amount: amount.toFixed(4),
      } as never, { transaction });
    }
  });
}
