// backend/src/tax/scenarios/planMembers.ts
import type { Scenario } from '../../models';

type PlanMember = Pick<Scenario, 'entityId' | 'name' | 'year'>;

/** A household plan holds scenarios that cannot be added up into one result. */
class PlanMembersError extends Error {
  /** Read by the terminal error handler, so the message reaches the client. */
  // fallow-ignore-next-line unused-class-member
  readonly status = 409;
}

/**
 * A plan answers one question about one tax year, so it holds at most one
 * scenario per entity and all of them are for the same year. Anything else
 * routes one year's dividends onto another year's return, or counts the same
 * corporation twice.
 */
export function assertPlanMembers(members: PlanMember[]): void {
  const describe = (list: PlanMember[]) => list.map((m) => `"${m.name}" (${m.year})`).join(', ');

  if (new Set(members.map((m) => m.year)).size > 1) {
    throw new PlanMembersError(
      `A household plan covers one tax year, but this one would mix ${describe(members)}. `
      + 'Remove or delete the scenarios from the other year.',
    );
  }
  for (const member of members) {
    const same = members.filter((m) => m.entityId === member.entityId);
    if (same.length > 1) {
      throw new PlanMembersError(
        `A household plan holds one scenario per person or corporation, but ${describe(same)} `
        + 'are for the same one. Remove or delete all but one of them.',
      );
    }
  }
}
