import { Op } from 'sequelize';
import { Category, Entity, Transaction } from '../../models';
import { resolveTaxTreatment } from './resolveTaxTreatment';

/** Treatments buildPersonalFacts reports as income from the corporation. */
const PERSONAL_INCOME_TREATMENTS = new Set([
  'eligible_dividend', 'non_eligible_dividend', 'salary', 'employment_income',
]);

/**
 * Which of a corporation's distribution rows already sit on somebody's personal
 * return: the row's other transfer leg is on a personal entity of the household
 * and is itself classified as a dividend or salary.
 *
 * A household plan routes the corporation's dividends to its owner. Routing one
 * the owner's T1 already reports taxed the same dollar twice.
 *
 * The leg counts whichever side carries the link, and whatever its date: a
 * dividend sent in December and received in January is on next year's T1.
 */
export async function reportedDistributionLegs(
  corpLegs: Transaction[],
  householdId: number,
): Promise<Set<number>> {
  const reported = new Set<number>();
  if (corpLegs.length === 0) return reported;

  const personal = await Entity.findAll({
    where: { householdId, kind: 'personal' }, attributes: ['id'],
  });
  const corpLegIds = corpLegs.map((t) => t.id);
  const linkedIds = corpLegs.flatMap((t) => (t.linkedTransactionId == null ? [] : [t.linkedTransactionId]));
  const otherLegs = await Transaction.findAll({
    where: {
      entityId: personal.map((e) => e.id),
      [Op.or]: [{ id: linkedIds }, { linkedTransactionId: corpLegIds }],
    },
  });
  if (otherLegs.length === 0) return reported;

  // A leg can be classified through its category, so resolve it exactly as the
  // personal builder does.
  const categories = await Category.findAll({ where: { householdId } });
  const maps = {
    catById: new Map(categories.map((c) => [
      c.id, { id: c.id, parentId: c.parentId, taxTreatment: c.taxTreatment },
    ])),
    catTreatment: new Map(categories.map((c) => [c.name, c.taxTreatment])),
  };
  const reportedLegIds = new Set<number>();
  for (const leg of otherLegs) {
    if (!PERSONAL_INCOME_TREATMENTS.has(resolveTaxTreatment(leg, maps))) continue;
    reportedLegIds.add(leg.id);
    if (leg.linkedTransactionId != null) reported.add(leg.linkedTransactionId);
  }
  for (const t of corpLegs) {
    if (t.linkedTransactionId != null && reportedLegIds.has(t.linkedTransactionId)) reported.add(t.id);
  }
  return reported;
}
