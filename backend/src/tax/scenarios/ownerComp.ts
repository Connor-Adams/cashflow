// backend/src/tax/scenarios/ownerComp.ts
//
// `ownerComp.<shareholderId>.<field>` levers, read back from the resolved corp
// facts (overrideKeys stamps them onto `facts.ownerComp`). One reading for both
// sides: the corporation's return pays them, the integration router taxes them.
import { D, Decimal, maxZero, sumD } from '../util/decimal';
import type { CorpDividendPaid, CorpTaxYearFacts } from '../engine/types';
import type { OwnerCompPlan } from './integrationRouter';

type OwnerCompField =
  'salary' | 'bonus' | 'eligibleDividend' | 'nonEligibleDividend' | 'capitalDividend';

type FactsWithLevers = CorpTaxYearFacts & {
  ownerComp?: Record<string, Partial<Record<OwnerCompField, Decimal>>>;
};

/** One plan per shareholder with any lever set, including levers set to zero. */
export function ownerCompPlansFromFacts(
  corpScenarioId: number,
  facts: CorpTaxYearFacts,
): OwnerCompPlan[] {
  const levers = (facts as FactsWithLevers).ownerComp ?? {};
  return Object.entries(levers).map(([shareholderId, fields]) => ({
    corpScenarioId,
    shareholderEntityId: Number(shareholderId),
    salary: fields.salary ?? D('0'),
    bonus: fields.bonus ?? D('0'),
    eligibleDividend: fields.eligibleDividend ?? D('0'),
    nonEligibleDividend: fields.nonEligibleDividend ?? D('0'),
    capitalDividend: fields.capitalDividend ?? D('0'),
  }));
}

const DIVIDEND_LEVERS = [
  ['eligibleDividend', 'eligible'],
  ['nonEligibleDividend', 'non_eligible'],
  ['capitalDividend', 'capital'],
] as const;

/**
 * Charge the levers to the corporation, so its T2 pays exactly what the router
 * puts on the shareholders' T1s.
 *
 * - Salary and bonus are on top of salary already paid, as they are on the T1.
 *   `corp.salaryPaid` is defined as the total to all shareholders, so when it is
 *   set the levers are part of it, and only raise it if they come to more.
 * - Dividends are on top of the ledger too, except that levers for the linked
 *   owner stand in for the ledger dividends a plan would otherwise route to
 *   them. Dividends already attributed to somebody stay.
 */
export function applyOwnerComp(
  facts: CorpTaxYearFacts,
  opts: { ownerEntityId: number | null; salaryIsTotal: boolean },
): CorpTaxYearFacts {
  const plans = ownerCompPlansFromFacts(0, facts);
  if (plans.length === 0) return facts;

  const salary = sumD(plans.map((p) => maxZero(p.salary.plus(p.bonus))));
  const salaryPaid = opts.salaryIsTotal
    ? Decimal.max(facts.salaryPaid, salary)
    : facts.salaryPaid.plus(salary);

  const ownerHasLevers = plans.some((p) => p.shareholderEntityId === opts.ownerEntityId);
  const ledger = ownerHasLevers ? facts.dividendsPaid.filter((d) => d.attributed) : facts.dividendsPaid;
  const fromLevers = plans.flatMap((p) => DIVIDEND_LEVERS.flatMap(([field, kind]): CorpDividendPaid[] => (
    p[field].greaterThan(0)
      ? [{
        source: `ownerComp.${p.shareholderEntityId}.${field}`,
        date: facts.fiscalYear.endDate,
        amount: p[field],
        kind,
        attributed: true,
      }]
      : [])));

  return { ...facts, salaryPaid, dividendsPaid: [...ledger, ...fromLevers] };
}
