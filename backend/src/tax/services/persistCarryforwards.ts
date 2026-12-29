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
 *
 * A balance typed in from a tax document stays: the CRA's figure beats one worked
 * out from whatever was imported. Returns the kinds it wrote.
 */
export async function persistCarryforwards(
  entityId: number,
  asOfYear: number,
  balances: ClosingBalances,
): Promise<Set<string>> {
  // One transaction, so a failure cannot leave half a year rolled.
  return sequelize.transaction(async (transaction) => {
    const kept = await Carryforward.findAll({
      where: { entityId, asOfYear, source: 'entered' },
      attributes: ['kind'],
      transaction,
    });
    const keptKinds = new Set<string>(kept.map((row) => row.kind));
    const written = Object.entries(balances).filter(([kind]) => !keptKinds.has(kind));
    for (const [kind, amount] of written) {
      await Carryforward.upsert({
        entityId, kind, asOfYear, amount: amount.toFixed(4), source: 'rolled',
      } as never, { transaction });
    }
    return new Set(written.map(([kind]) => kind));
  });
}
