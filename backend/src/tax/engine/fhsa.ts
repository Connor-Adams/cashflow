import { Decimal, maxZero } from '../util/decimal';
import type { PersonalCarryforwards, RateTable } from './types';

/**
 * FHSA participation room for the year, from the balances it opens on.
 *
 * With no room on record the year gets the annual limit, less whatever the
 * lifetime cap no longer leaves: the annual limit alone would re-grant $8,000 a
 * year to someone who has used up their $40,000. A zero that IS on record means
 * no room, as after over-contributing.
 */
export function fhsaRoomAvailable(opening: PersonalCarryforwards, r: RateTable): Decimal {
  if (opening.fhsaRoomKnown || opening.fhsaRoom.greaterThan(0)) return opening.fhsaRoom;
  const lifetimeRemaining = maxZero(
    r.fhsaLifetimeLimit.minus(opening.fhsaLifetimeContributions),
  );
  return Decimal.min(r.fhsaAnnualLimit, lifetimeRemaining);
}
