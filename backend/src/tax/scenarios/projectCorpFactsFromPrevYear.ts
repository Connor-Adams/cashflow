// backend/src/tax/scenarios/projectCorpFactsFromPrevYear.ts
import { D } from '../util/decimal';
import { Entity, Scenario } from '../../models';
import { isPersonalServicesBusinessYear } from '../../models/Entity';
import { computeCorpScenario } from './computeCorpScenario';
import { setCorpProjector } from './projectionPorts';
import { loadScenarioParent } from './scenarioAncestry';
import { computeCorpCarryforwards } from '../services/rollCorpCarryforwards';
import type { CorpTaxYearFacts, IncomeItem } from '../engine/types';

/**
 * Build a CorpTaxYearFacts shell for a projection_root corp scenario.
 *
 * Algorithm:
 *   1. Validate scenario is kind='projection_root' with a parentId.
 *   2. Load parent scenario; require same entityId; require parent.year + 1 === this.year.
 *      (Per P8a convention, year corresponds to the calendar fiscal year.)
 *   3. Resolve parent facts + compute parent return (uses cache if available).
 *   4. Compute the balances the parent closes on.
 *   5. Build year-N+1 facts: empty dividendsPaid/salaryPaid/capitalGainEvents
 *      (no actuals for the future), opening on those balances, and income
 *      arrays seeded from prior year × (1 + inflation).
 *
 * Reads only. Viewing or computing a projection never writes a carryforward row.
 */
export async function projectCorpFactsFromPrevYear(
  scenarioId: number,
): Promise<CorpTaxYearFacts> {
  const scenario = await Scenario.findByPk(scenarioId);
  if (!scenario) throw new Error(`scenario id=${scenarioId} not found`);
  if (scenario.kind !== 'projection_root') {
    throw new Error(`projectCorpFactsFromPrevYear requires kind='projection_root', got '${scenario.kind}'`);
  }
  if (scenario.parentId === null) {
    throw new Error(`projection_root scenario id=${scenarioId} must have a parent`);
  }

  const parent = (await loadScenarioParent(scenario))!;
  if (parent.year + 1 !== scenario.year) {
    throw new Error(`projection_root year ${scenario.year} must be parent year (${parent.year}) + 1`);
  }

  const { result: parentReturn, facts: parentFacts } = await computeCorpScenario(parent.id);
  // Balances the parent SCENARIO closes on. Computed, never stored: the stored
  // rows belong to the entity's real return, and the parent may be a what-if.
  // Scenario results are serialised, so the totals come back as strings.
  const total = (key: string) =>
    D(String(parentReturn.totals[key] ?? '0'));
  const closing = computeCorpCarryforwards({
    gripEnding: total('gripEnding'),
    cdaEnding: total('cdaEnding'),
    erdtohEnding: total('erdtohEnding'),
    nerdtohEnding: total('nerdtohEnding'),
    nonCapLossEnding: total('nonCapLossEnding'),
    netCapitalLossEnding: total('netCapitalLossEnding'),
  });

  // Inflation multiplier
  const assumptions = scenario.assumptions as { inflation?: number };
  const inflationMult = D('1').plus(D(String(assumptions.inflation ?? 0)));

  // Spread first so a business row keeps its revenue/expense `side`.
  function scaleItems<T extends IncomeItem>(items: T[], tag: string): T[] {
    return items.map((item) => ({
      ...item,
      source: `projection:${tag}:${item.source}`,
      amount: item.amount.times(inflationMult),
      cadAmount: item.cadAmount.times(inflationMult),
    }));
  }

  const carryforwards = {
    grip: closing.grip,
    cda: closing.cda,
    erdtoh: closing.erdtoh,
    nerdtoh: closing.nerdtoh,
    nonCapLoss: closing.non_cap_loss,
    netCapitalLoss: closing.cap_loss,
  };

  // PSB status is decided per year, so the projected year reads its own flag
  // rather than inheriting the parent year's.
  const entity = await Entity.findByPk(scenario.entityId);
  const personalServicesBusiness = entity != null
    && isPersonalServicesBusinessYear(entity, scenario.year);

  return {
    fiscalYear: {
      startDate: `${scenario.year}-01-01`,
      endDate: `${scenario.year}-12-31`,
    },
    jurisdiction: parentFacts.jurisdiction,
    activeBusinessIncome: scaleItems(parentFacts.activeBusinessIncome, 'active'),
    investmentIncome: {
      interest: scaleItems(parentFacts.investmentIncome.interest, 'interest'),
      eligibleDividends: scaleItems(parentFacts.investmentIncome.eligibleDividends, 'eligible-div'),
      nonEligibleDividends: scaleItems(parentFacts.investmentIncome.nonEligibleDividends, 'non-elig-div'),
      rentNet: scaleItems(parentFacts.investmentIncome.rentNet, 'rent-net'),
    },
    capitalGainEvents: [], // realisation events; not projected forward by default
    dividendsPaid: [],     // future declarations don't exist
    salaryPaid: D('0'),    // future T4 box 14 doesn't exist
    carryforwards,
    ...(personalServicesBusiness ? { personalServicesBusiness: true } : {}),
  };
}

// Register the corp projector so resolveCorpScenario can dispatch projection_root
// roots through the port without importing this module (which reaches
// resolveCorpScenario through computeCorpScenario; importing back would re-form
// the cycle).
setCorpProjector(projectCorpFactsFromPrevYear);
