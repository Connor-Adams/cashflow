// backend/src/tax/scenarios/projectPersonalFactsFromPrevYear.ts
import { D } from '../util/decimal';
import { Carryforward, InstalmentPayment, Scenario } from '../../models';
import { computeScenario } from './computeScenario';
import { loadScenarioParent } from './scenarioAncestry';
import { setPersonalProjector } from './projectionPorts';
import { computePersonalCarryforwards } from '../services/rollPersonalCarryforwards';
import { ratesFor } from '../engine/brackets';
import type { TaxYearFacts, IncomeItem, RrspContrib } from '../engine/types';

/**
 * Build a TaxYearFacts shell for a projection_root scenario.
 *
 * Algorithm:
 *   1. Validate scenario is kind='projection_root' with a parentId.
 *   2. Load parent scenario; require same entityId; require parent.year + 1 === this.year.
 *   3. Compute parent year (uses cache if available); resolve its facts.
 *   4. Compute the balances the parent closes on.
 *   5. Build year-N+1 facts: empty actuals (no txns/slips for the future),
 *      opening on those balances, income arrays seeded from prior year ×
 *      (1 + inflation).
 *
 * Reads only. Viewing or computing a projection never writes a carryforward row.
 */
export async function projectPersonalFactsFromPrevYear(
  scenarioId: number,
): Promise<TaxYearFacts> {
  const scenario = await Scenario.findByPk(scenarioId);
  if (!scenario) throw new Error(`scenario id=${scenarioId} not found`);
  if (scenario.kind !== 'projection_root') {
    throw new Error(`projectPersonalFactsFromPrevYear requires kind='projection_root', got '${scenario.kind}'`);
  }
  if (scenario.parentId === null) {
    throw new Error(`projection_root scenario id=${scenarioId} must have a parent`);
  }

  const parent = (await loadScenarioParent(scenario))!;
  if (parent.year + 1 !== scenario.year) {
    throw new Error(`projection_root year ${scenario.year} must be parent year (${parent.year}) + 1`);
  }

  const { result: parentReturn, facts: parentFacts } = await computeScenario(parent.id);
  // Balances the parent SCENARIO closes on. Computed, never stored: the stored
  // rows belong to the entity's real return, and the parent may be a what-if.
  const closing = computePersonalCarryforwards(
    { lines: parentReturn.lines as never, totals: parentReturn.totals as never },
    parentFacts,
    ratesFor(parent.year),
  );

  // Inflation multiplier
  const assumptions = scenario.assumptions as { inflation?: number };
  const inflationMult = D('1').plus(D(String(assumptions.inflation ?? 0)));

  function scaleItems(items: IncomeItem[], tag: string): IncomeItem[] {
    return items.map((item) => ({
      source: `projection:${tag}:${item.source}`,
      amount: item.amount.times(inflationMult),
      cadAmount: item.cadAmount.times(inflationMult),
    }));
  }
  function scaleRrsp(items: RrspContrib[]): RrspContrib[] {
    return items.map((item) => ({
      source: `projection:${item.source}`,
      amount: item.amount.times(inflationMult),
      date: item.date,
    }));
  }

  // The projected year has no slips, so its employment income starts from the
  // parent's T4s where it has them. The transactions behind a T4 are net pay
  // deposits, and growing those understated every later year.
  const t4s = parentFacts.slips.filter((s) => s.slipType === 'T4');
  const employment: IncomeItem[] = t4s.length === 0 ? parentFacts.employmentIncome : t4s.map((s) => {
    const gross = s.boxes['box14'] ?? D('0');
    return { source: `Slip T4 #${s.slipId} box 14`, amount: gross, cadAmount: gross };
  });

  // Instalments are paid, not derived from the parent year, so they are read.
  const instRows = await InstalmentPayment.findAll({
    where: { entityId: scenario.entityId, year: scenario.year },
  });
  const seededInstalments = instRows.length > 0 ? null : await Carryforward.findOne({
    where: { entityId: scenario.entityId, asOfYear: parent.year, kind: 'instalments_paid' },
  });
  const carryforwards = {
    netCapitalLoss: closing.cap_loss,
    rrspRoom: closing.rrsp_room,
    nonCapLoss: closing.non_cap_loss,
    instalmentsPaid: instRows.length > 0
      ? instRows.reduce((sum, r) => sum.plus(D(r.amount as unknown as string)), D('0'))
      : D(seededInstalments?.amount ?? '0'),
    fhsaLifetimeContributions: closing.fhsa_lifetime_contribs,
    fhsaRoom: closing.fhsa_room,
  };

  return {
    year: scenario.year,
    jurisdiction: parentFacts.jurisdiction,
    employmentIncome: scaleItems(employment, 'employment'),
    selfEmploymentIncome: scaleItems(parentFacts.selfEmploymentIncome, 'self-emp'),
    selfEmploymentExpenses: scaleItems(parentFacts.selfEmploymentExpenses, 'self-emp-exp'),
    interestIncome: scaleItems(parentFacts.interestIncome, 'interest'),
    eligibleDividends: scaleItems(parentFacts.eligibleDividends, 'eligible-div'),
    nonEligibleDividends: scaleItems(parentFacts.nonEligibleDividends, 'non-elig-div'),
    capitalGainEvents: [], // capital gains are realisation events; do not project forward by default
    rrspContribs: scaleRrsp(parentFacts.rrspContribs),
    fhsaContribs: scaleRrsp(parentFacts.fhsaContribs),
    donations: scaleItems(parentFacts.donations, 'donations'),
    rentalIncome: scaleItems(parentFacts.rentalIncome, 'rental-income'),
    rentalExpenses: scaleItems(parentFacts.rentalExpenses, 'rental-exp'),
    medicalExpenses: scaleItems(parentFacts.medicalExpenses, 'medical-exp'),
    slips: [], // future slips don't exist
    carryforwards,
    ageAtYearEnd: parentFacts.ageAtYearEnd + 1,
    // CPP/OAS benefits carry forward scaled with inflation (both are
    // CPI-indexed). oasBenefits feeds both the L11300 income line and the
    // L23500 clawback cap, so the cap tracks the projected year's OAS.
    cppBenefits: parentFacts.cppBenefits?.times(inflationMult),
    oasBenefits: parentFacts.oasBenefits?.times(inflationMult),
  };
}

// Register the projector so resolveScenario can dispatch projection_root roots
// through the port without importing this module (which reaches
// resolveScenario through computeScenario; importing back would re-form the cycle).
setPersonalProjector(projectPersonalFactsFromPrevYear);
