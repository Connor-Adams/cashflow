import { Op, type Transaction } from 'sequelize';
import { Account } from '../models/Account';
import { Household } from '../models/Household';
import { HoldingSnapshot } from '../models/HoldingSnapshot';
import { InvestmentActivity } from '../models/InvestmentActivity';
import { PortfolioForwardProjection } from '../models/PortfolioForwardProjection';
import { SecurityDividend } from '../models/SecurityDividend';
import { Security } from '../models/Security';
import { computeForwardProjection, type PaymentEvent } from './forwardIncome';
import { latestActivePositions } from './latestHoldings';
import { exchange, loadRatesToCad } from './ratesToCad';
import { logger } from '../observability/logger';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Units held per security. The statement's currency says nothing about what the security pays in. */
async function latestUnitsByHousehold(householdId: number, asOf: Date): Promise<Map<number, number>> {
  const asOfDate = asOf.toISOString().slice(0, 10);
  const invAccounts = await Account.findAll({
    where: {
      householdId,
      accountType: 'investment',
      [Op.or]: [{ closedAt: null }, { closedAt: { [Op.gt]: asOfDate } }],
    },
    attributes: ['id'],
  });
  if (invAccounts.length === 0) return new Map();
  const acctIds = invAccounts.map((a) => a.id);

  const snapshots = await HoldingSnapshot.findAll({
    where: {
      accountId: { [Op.in]: acctIds },
      statementDate: { [Op.lte]: asOf.toISOString().slice(0, 10) },
    },
    // The order latestActivePositions requires: id DESC breaks same-date ties
    // (corrected re-imports) in favour of the newest row. Without it they are
    // arbitrary on Postgres and the quantity is nondeterministic.
    order: [
      ['statementDate', 'DESC'],
      ['id', 'DESC'],
    ],
  });

  const bySecurity = new Map<number, number>();
  for (const s of latestActivePositions(snapshots)) {
    const qty = Number(s.quantity);
    if (qty === 0) continue;
    bySecurity.set(s.securityId, (bySecurity.get(s.securityId) ?? 0) + qty);
  }
  return bySecurity;
}

export interface RebuildResult {
  rebuilt: number;
  deleted: number;
}

export async function rebuildForwardProjectionsForHousehold(
  householdId: number,
  asOf: Date = new Date(),
): Promise<RebuildResult> {
  const holdings = await latestUnitsByHousehold(householdId, asOf);
  const securityIds = [...holdings.keys()];

  let divEvents: SecurityDividend[] = [];
  let intEvents: InvestmentActivity[] = [];
  if (securityIds.length > 0) {
    const cutoff = new Date(asOf.getTime() - 395 * ONE_DAY_MS); // 13mo window for safety
    divEvents = await SecurityDividend.findAll({
      where: {
        securityId: { [Op.in]: securityIds },
        exDividendDate: { [Op.gte]: cutoff.toISOString().slice(0, 10) },
      },
    });
    const invAccounts = await Account.findAll({
      where: {
        householdId,
        accountType: 'investment',
        [Op.or]: [{ closedAt: null }, { closedAt: { [Op.gt]: asOf.toISOString().slice(0, 10) } }],
      },
      attributes: ['id'],
    });
    intEvents = await InvestmentActivity.findAll({
      where: {
        accountId: { [Op.in]: invAccounts.map((a) => a.id) },
        securityId: { [Op.in]: securityIds },
        activityType: 'interest',
        tradeDate: { [Op.gte]: cutoff.toISOString().slice(0, 10) },
      },
    });
  }

  const securities = await Security.findAll({ where: { id: { [Op.in]: securityIds } } });
  const secById = new Map(securities.map((s) => [s.id, s]));

  // Payments are projected in the security's currency. One made in another
  // currency (interest a broker credits in CAD on a USD security) is converted.
  const paidInAnother = [...divEvents, ...intEvents].flatMap((e) => {
    const own = secById.get(e.securityId as number)?.currency;
    return own && own !== e.currency ? [own, e.currency] : [];
  });
  const rates = await loadRatesToCad(paidInAnother, asOf.toISOString().slice(0, 10));

  let rebuilt = 0;
  for (const [securityId, qty] of holdings.entries()) {
    const sec = secById.get(securityId);
    if (!sec) continue;

    const payment = (date: string, amount: number, currency: string): PaymentEvent[] => {
      const perShareAmount = exchange(amount, currency, sec.currency, rates);
      if (perShareAmount == null) {
        logger.warn({ securityId, currency, module: 'portfolio' }, 'portfolio_forward_income_missing_fx_rate');
        return [];
      }
      return Number.isFinite(perShareAmount) ? [{ date: new Date(date), perShareAmount }] : [];
    };

    const divPayments = divEvents
      .filter((d) => d.securityId === securityId)
      .flatMap((d) => payment(d.exDividendDate, Number(d.amount), d.currency));

    const intPayments = intEvents
      .filter((a) => a.securityId === securityId && a.amount != null)
      .flatMap((a) => payment(a.tradeDate, Number(a.amount) / qty, a.currency));

    const proj = computeForwardProjection({
      securityId,
      qtyToday: qty,
      currency: sec.currency,
      dividendEvents: divPayments,
      interestEvents: intPayments,
      asOf,
    });

    const updateValues = {
      qtyBasis: String(proj.qtyBasis),
      annualDividendPerShare: String(proj.annualDividendPerShare),
      annualInterestPerShare: String(proj.annualInterestPerShare),
      projectedAnnualIncomeNative: String(proj.projectedAnnualIncomeNative.toFixed(2)),
      currency: proj.currency,
      cadenceLabel: proj.cadenceLabel,
      medianSpacingDays: proj.medianSpacingDays,
      cvPct: proj.cvPct === null ? null : String(proj.cvPct),
      unreliable: proj.unreliable,
      nextExDivDates: proj.nextExDivDates,
      computedAt: asOf,
      staleAt: null,
    };
    await PortfolioForwardProjection.upsert(
      { householdId, securityId, ...updateValues },
      { conflictFields: ['household_id', 'security_id'] as unknown as ('householdId' | 'securityId')[] },
    );
    rebuilt++;
  }

  const deleteWhere = securityIds.length > 0
    ? { householdId, securityId: { [Op.notIn]: securityIds } }
    : { householdId };
  const deleted = await PortfolioForwardProjection.destroy({ where: deleteWhere });

  return { rebuilt, deleted };
}

export async function rebuildForwardProjectionsForAllHouseholds(
  asOf: Date = new Date(),
): Promise<{ households: number; rebuilt: number; deleted: number }> {
  const households = await Household.findAll({ attributes: ['id'] });
  let rebuilt = 0;
  let deleted = 0;
  for (const hh of households) {
    const r = await rebuildForwardProjectionsForHousehold(hh.id, asOf);
    rebuilt += r.rebuilt;
    deleted += r.deleted;
  }
  return { households: households.length, rebuilt, deleted };
}

/**
 * Both stale-markers take the transaction that changed the ledger, so the mark
 * commits or rolls back with it (see forwardIncomeStaleHooks).
 */
export async function markStaleForHousehold(
  householdId: number,
  securityId?: number,
  transaction?: Transaction,
): Promise<void> {
  const where: { householdId: number; securityId?: number } = { householdId };
  if (securityId !== undefined) where.securityId = securityId;
  await PortfolioForwardProjection.update(
    { staleAt: new Date() },
    { where, ...(transaction ? { transaction } : {}) },
  );
}

export async function markStaleForAllHoldersOfSecurity(
  securityId: number,
  transaction?: Transaction,
): Promise<void> {
  await PortfolioForwardProjection.update(
    { staleAt: new Date() },
    { where: { securityId }, ...(transaction ? { transaction } : {}) },
  );
}
