/** Apply a new or changed rule to the transactions already in the ledger. */
import { scheduleInternalBackfill } from '../import/backfillCoordinator';

/** The part of a rule that decides which transactions it can touch. */
export type RuleReach = {
  merchantPattern: string;
  matchKind: string;
  effectiveFrom: string | null;
  effectiveTo: string | null;
};

/**
 * Map a rule's shape to the InternalBackfillRequest parameters. Regex
 * patterns can't be expressed as SQL LIKE so we drop the merchant filter
 * and re-enrich the whole effective-date range — correct but heavier.
 */
export function ruleToBackfillScope(rule: RuleReach): {
  merchantPattern: string | null;
  dateFrom: string | null;
  dateTo: string | null;
} {
  const merchantPattern =
    rule.matchKind === 'regex' || !rule.merchantPattern ? null : rule.merchantPattern;
  return {
    merchantPattern,
    dateFrom: rule.effectiveFrom,
    dateTo: rule.effectiveTo,
  };
}

/**
 * Queue it. Call this once the rule is committed: the run reads rules on its own
 * connection. A changed rule needs two, one for what it used to match.
 */
export function scheduleRuleBackfill(householdId: number, rule: RuleReach, source: string): void {
  scheduleInternalBackfill({ householdId, ...ruleToBackfillScope(rule), source });
}
