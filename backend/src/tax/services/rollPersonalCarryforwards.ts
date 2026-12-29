import { D, Decimal, maxZero, sumD } from '../util/decimal';
import { ratesFor } from '../engine/brackets';
import { taxableCapitalGains } from '../engine/capital-gains';
import type { TaxReturn, TaxYearFacts, RateTable } from '../engine/types';
import { persistCarryforwards } from './persistCarryforwards';

export type RollResult = {
  written: Array<{ kind: string; amount: Decimal }>;
};

type PersonalBalances = Record<
  'cap_loss' | 'non_cap_loss' | 'rrsp_room' | 'fhsa_room' | 'fhsa_lifetime_contribs', Decimal
>;

/** A line's amount; a scenario's return is serialised, so it may be a string. */
function lineAmount(ret: Pick<TaxReturn, 'lines'>, code: string): Decimal {
  return D(String(ret.lines.find((l) => l.code === code)?.amount ?? 0));
}

/**
 * The balances a year closes on, which the next year opens on. Pure: a
 * projection calls this on what-if facts, so it must never write.
 *
 * Throws RateTableMissingError when next year has no rate table: its RRSP dollar
 * limit is not known, and next year cannot be computed without one anyway.
 */
export function computePersonalCarryforwards(
  ret: Pick<TaxReturn, 'lines' | 'totals'>,
  facts: TaxYearFacts,
  r: RateTable,
): PersonalBalances {
  // Net capital loss carried = prior balance + new includable losses − amounts
  // applied against gains. Delegate to the engine so the roll matches buildT1
  // exactly: superficial-loss-denied amounts are added back (a denied loss
  // adjusts the repurchased shares' ACB, never the carry) and the tiered
  // post-June-2024 inclusion rate is honoured.
  const netCapLoss = taxableCapitalGains(
    facts.capitalGainEvents,
    r,
    facts.carryforwards.netCapitalLoss,
  ).carryforwardRemaining;

  // Non-cap loss: subtract the amount buildT1 applied on L26000 this year
  // (applied = min(netIncome, carry)) so the same loss can't deduct again in
  // year N+1. ret.totals.netIncome is a Decimal on the live-engine path but a
  // JSON-serialised string on the projection path — coerce defensively.
  // Auto-detection of NEW non-cap losses (e.g. an SE loss exceeding income) is
  // still deferred until the engine surfaces the full loss picture.
  const netIncome = maxZero(D(String(ret.totals?.netIncome ?? 0)));
  const nonCapLossApplied = Decimal.min(netIncome, facts.carryforwards.nonCapLoss);
  const nonCapLoss = maxZero(facts.carryforwards.nonCapLoss.minus(nonCapLossApplied));

  // RRSP room (CRA T4040, Chart 3): prior balance less contributions, plus 18% of
  // THIS year's earned income, capped at NEXT year's dollar limit — the room is
  // next year's — less this year's pension adjustment.
  //
  // Earned income comes off the return, not the facts: with a T4, line 10100 is
  // gross box 14 while the employment transactions are net pay deposits.
  // Employment is floored at zero; business and rental losses count in full.
  // Not modelled: support payments, CPP disability, pension adjustment reversals
  // and past service adjustments.
  const earnedIncome = maxZero(lineAmount(ret, 'L10100'))
    .plus(lineAmount(ret, 'L13500'))
    .plus(lineAmount(ret, 'L12600'));
  const pensionAdjustment = sumD(
    facts.slips.filter((s) => s.slipType === 'T4').map((s) => s.boxes['box52'] ?? D('0')),
  );
  const newRoom = maxZero(
    Decimal.min(maxZero(earnedIncome).times('0.18'), ratesFor(facts.year + 1).rrspAnnualLimit)
      .minus(pensionAdjustment),
  );
  const contribsUsed = sumD(facts.rrspContribs.map(c => c.amount));
  const rrspRoom = maxZero(facts.carryforwards.rrspRoom.plus(newRoom).minus(contribsUsed));

  // FHSA room accumulates, then is bounded by what the $40k lifetime cap leaves.
  //
  // This used to be min(annualLimit, lifetimeRemaining), which capped the stored
  // value at one year's limit forever — so an unused year vanished and no read-side
  // change could ever allow a catch-up contribution. CRA lets up to one year's
  // unused participation room carry forward, exactly as the RRSP line above does.
  const fhsaAnnualLimit = r.fhsaAnnualLimit;
  const fhsaLifetimeLimit = r.fhsaLifetimeLimit;
  const fhsaUsed = sumD(facts.fhsaContribs.map(c => c.amount));
  const priorLifetimeContribs = facts.carryforwards.fhsaLifetimeContributions;
  const newLifetimeContribs = priorLifetimeContribs.plus(fhsaUsed);
  const lifetimeRemaining = maxZero(fhsaLifetimeLimit.minus(newLifetimeContribs));
  // CRA: next year's participation room is next year's annual limit plus this
  // year's UNUSED room, and the carry-forward is itself capped at one annual
  // limit — so the most anyone can have available is two years' worth.
  //
  // `carryforwards.fhsaRoom` is what was available THIS year. Zero means the roll
  // has never run for this entity, in which case this year's room was the annual
  // limit.
  const roomThisYear = facts.carryforwards.fhsaRoom.greaterThan(0)
    ? facts.carryforwards.fhsaRoom
    : fhsaAnnualLimit;
  const unusedThisYear = Decimal.min(maxZero(roomThisYear.minus(fhsaUsed)), fhsaAnnualLimit);
  const fhsaRoom = Decimal.min(fhsaAnnualLimit.plus(unusedThisYear), lifetimeRemaining);

  return {
    cap_loss: netCapLoss,
    non_cap_loss: nonCapLoss,
    rrsp_room: rrspRoom,
    fhsa_room: fhsaRoom,
    fhsa_lifetime_contribs: newLifetimeContribs,
  };
}

/**
 * Roll forward personal carryforwards from year N to year N+1: compute the
 * closing balances of the entity's real return and store them as asOfYear = N.
 * (Carryforward `asOfYear` = N means "balances at end of year N", consumed by year N+1's facts.)
 */
export async function rollPersonalCarryforwards(
  entityId: number,
  year: number,
  ret: TaxReturn,
  facts: TaxYearFacts,
  r: RateTable,
): Promise<RollResult> {
  const balances = computePersonalCarryforwards(ret, facts, r);
  const written = await persistCarryforwards(entityId, year, balances);
  return {
    written: Object.entries(balances)
      .filter(([kind]) => written.has(kind))
      .map(([kind, amount]) => ({ kind, amount })),
  };
}
