import { D, Decimal, maxZero } from '../util/decimal';
import type { RateTable } from './types';

/**
 * Employee CPP split the way the T4 reports it: `firstTier` is box 16 (base plus
 * first additional, up to the YMPE), `cpp2` is box 16A (second additional, YMPE to
 * YAMPE).
 */
export function computeCppEmployeeParts(
  employmentIncome: Decimal,
  r: RateTable,
): { firstTier: Decimal; cpp2: Decimal } {
  if (employmentIncome.lessThanOrEqualTo(r.cpp.basicExemption)) {
    return { firstTier: D('0'), cpp2: D('0') };
  }
  const baseBase = Decimal.min(employmentIncome, r.cpp.ympe).minus(r.cpp.basicExemption);
  const firstTier = maxZero(baseBase).times(r.cpp.employeeRate);
  const cpp2Base = maxZero(
    Decimal.min(employmentIncome, r.cpp.yampe).minus(r.cpp.ympe)
  );
  return { firstTier, cpp2: cpp2Base.times(r.cpp.cpp2Rate) };
}

/**
 * Enhanced CPP on employment income (L22215): the first-additional share of the
 * first-tier contribution, plus all of CPP2. The remainder of the first tier is base
 * CPP, the only part that earns the L30800 credit.
 */
export function enhancedCppDeduction(firstTier: Decimal, cpp2: Decimal, r: RateTable): Decimal {
  const firstAdditionalRate = maxZero(r.cpp.employeeRate.minus(r.cpp.baseRate));
  const firstAdditional = r.cpp.employeeRate.greaterThan(0)
    ? firstTier.times(firstAdditionalRate).dividedBy(r.cpp.employeeRate)
    : D('0');
  return firstAdditional.plus(cpp2);
}

export function computeEiEmployee(employmentIncome: Decimal, r: RateTable): Decimal {
  const base = Decimal.min(employmentIncome, r.ei.maxInsurable);
  return base.times(r.ei.employeeRate);
}

/** The CPP a year's employment already accounts for (Schedule 8 Part 3). */
export type EmploymentCpp = {
  /** Pensionable earnings: T4 box 26, or box 14 when box 26 is blank. */
  pensionableEarnings: Decimal;
  /** Base plus first additional contributions deducted from pay (T4 box 16). */
  firstTier: Decimal;
  /** Second additional contributions deducted from pay (T4 box 16A). */
  cpp2: Decimal;
};

const NO_EMPLOYMENT: EmploymentCpp = { pensionableEarnings: D('0'), firstTier: D('0'), cpp2: D('0') };

/**
 * Self-employment earnings subject to first-tier CPP and to CPP2, after employment
 * has used its share of the basic exemption, the YMPE and the CPP2 band — Schedule 8
 * (5000-S8, 2025) Part 5, lines 4 to 42. With no employment it reduces to Part 4,
 * so one calculation serves both.
 *
 * Room is measured by contributions actually made, not by employment earnings, as
 * the form does: pay the employer under-deducted on leaves room that
 * self-employment income then fills.
 * https://www.canada.ca/content/dam/cra-arc/formspubs/pbg/5000-s8/5000-s8-25e.txt
 */
function selfEmployedCppEarnings(
  selfEmploymentIncome: Decimal,
  employment: EmploymentCpp,
  r: RateTable,
): { firstTier: Decimal; cpp2: Decimal } {
  const { ympe, yampe, basicExemption, employeeRate, cpp2Rate } = r.cpp;

  // Part 3 lines 20 and 23: deducted minus required, per tier.
  const required = computeCppEmployeeParts(employment.pensionableEarnings, r);
  const firstTierExcess = employment.firstTier.minus(required.firstTier);
  const cpp2Excess = employment.cpp2.minus(required.cpp2);
  // Lines 5-16: contributions that count. One tier's excess covers the other's
  // shortfall; beyond that it is an overpayment and uses up no room.
  const firstTierCounted = Decimal.min(employment.firstTier, required.firstTier)
    .plus(Decimal.min(maxZero(cpp2Excess), maxZero(firstTierExcess.negated())));
  const cpp2Counted = Decimal.min(employment.cpp2, required.cpp2)
    .plus(Decimal.min(maxZero(firstTierExcess), maxZero(cpp2Excess.negated())));

  // Lines 17-30: first-tier room, less any basic exemption employment left unused.
  const firstTierMax = ympe.minus(basicExemption);
  const firstTierRoom = maxZero(firstTierMax.minus(firstTierCounted.dividedBy(employeeRate)));
  const unusedExemption = maxZero(basicExemption.minus(employment.pensionableEarnings));
  const exemptionApplied = maxZero(
    unusedExemption.minus(maxZero(selfEmploymentIncome.minus(firstTierMax))),
  );
  const firstTier = maxZero(
    Decimal.min(selfEmploymentIncome, firstTierRoom).minus(exemptionApplied),
  );

  // Lines 31-42: CPP2 only once the two incomes together pass the YMPE.
  const combined = selfEmploymentIncome.plus(Decimal.min(employment.pensionableEarnings, yampe));
  if (combined.lessThanOrEqualTo(ympe)) return { firstTier, cpp2: D('0') };
  const cpp2Room = yampe.minus(ympe).minus(cpp2Counted.dividedBy(cpp2Rate));
  const cpp2 = maxZero(
    Decimal.min(cpp2Room, selfEmploymentIncome.minus(unusedExemption).minus(firstTier)),
  );
  return { firstTier, cpp2 };
}

/**
 * Self-employed CPP, split the way CRA Schedule 8 (5000-S8) splits it: Part 4 for
 * self-employment income alone, Part 5 when there is employment income too. The
 * self-employed pay both shares, so every rate is twice the employee one (figures
 * here are 2025's; the base rate falls to 9.5% combined in 2027):
 *
 *   - `total` → L42100, payable with the return (Part 4 line 14, Part 5 line 49).
 *   - `base` (9.9%) — half is credited on L31000 (line 15 / 70), half deducted.
 *   - `enhanced` — the first additional 2% (the split `enhancedCppDeduction` makes
 *     for a T4) plus all of CPP2 (8%). Both shares are deductible.
 *
 * Unlike employment income, the enhanced share does NOT go on L22215: Schedule 8
 * adds it to the employer half of base and sends the sum to L22200 (Part 4 line 17,
 * Part 5 line 88). L22215 is enhanced CPP on employment income only (Part 3 lines
 * 28/48, Part 5 line 69).
 *
 * Not modelled: a CPP overpayment on employment income (Part 3 line 24, e.g. two
 * employers each deducting to the maximum) reduces L42100 on line 48, or is
 * refunded on L44800. The engine has no L44800 for employees either.
 */
export function computeCppSelfEmployedParts(
  selfEmploymentIncome: Decimal,
  r: RateTable,
  employment: EmploymentCpp = NO_EMPLOYMENT,
): { total: Decimal; base: Decimal; enhanced: Decimal } {
  const earnings = selfEmployedCppEarnings(selfEmploymentIncome, employment, r);
  const firstTier = earnings.firstTier.times(r.cpp.employeeRate).times(2);
  const cpp2 = earnings.cpp2.times(r.cpp.cpp2Rate).times(2);
  const total = firstTier.plus(cpp2);
  const enhanced = enhancedCppDeduction(firstTier, cpp2, r);
  return { total, base: total.minus(enhanced), enhanced };
}
