// backend/src/tax/scenarios/computeHouseholdPlan.ts
import { Entity, HouseholdPlan, Scenario } from '../../models';
import { D, sumD, type Decimal } from '../util/decimal';
import { computeCorpScenario, type ComputeCorpScenarioResult } from './computeCorpScenario';
import { computeGroupAaii } from './computeGroupAaii';
import { computeScenario, type ComputeScenarioResult } from './computeScenario';
import {
  synthesizeScenarioReturn,
  type ScenarioReturnResult,
} from './computeScenarioReturn';
import {
  integrationRouter,
  type OwnerCompPlan,
  type CorpReturnSummary,
  type IntegrationRouterOutput,
  type PersonalAdditions,
} from './integrationRouter';
import {
  intercorpRouter,
  type CorpReceivedDivs,
  type IntercorpDistribution,
  type IntercorpRouterOutput,
} from './intercorpRouter';
import {
  spouseRouter,
  type SpouseRouterOutput,
  type SpouseRouterPersonalInput,
} from './spouseRouter';
import { resolveCorpScenario } from './resolveCorpScenario';
import { resolveScenario } from './resolveScenario';
import { buildT1 } from '../engine/t1';
import { buildT2 } from '../engine/t2';
import { ratesFor } from '../engine/brackets';
import type { CorpTaxYearFacts, TaxYearFacts } from '../engine/types';

export interface HouseholdPlanComputeResult {
  planId: number;
  corp: CorpResult[];
  personal: PersonalResult[];
  intercorp: IntercorpRouterOutput;
  integration: IntegrationRouterOutput;
  /**
   * P10: spouseRouter output kept in its own bucket (parallel to `integration`)
   * so router-specific warnings remain attributable. Shifts are applied to
   * personal T1s inside the orchestrator; consumers can use `byEntityId` for
   * reconciliation / UI display.
   */
  spouse: SpouseRouterOutput;
}

/** Spouse-router shift amounts already applied to a personal scenario's T1. */
type SpouseShift = SpouseRouterOutput['byEntityId'][number];

const OWNER_COMP_RE =
  /^ownerComp\.(\d+)\.(salary|bonus|eligibleDividend|nonEligibleDividend|capitalDividend)$/;
const INTERCORP_RE = /^intercorp\.(\d+)\.(eligible|nonEligible|capital|ownershipPercent)$/;

/**
 * The WIRE-shaped result, not the full computation. This whole structure is
 * serialised by GET /api/tax/household-plans/:id/compute, and a computation also
 * carries the resolved facts it ran on — an engine input holding every transaction
 * amount, which exists for the completeness gate and is no part of the API contract.
 */
type CorpResult = { scenario: Scenario; computed: ScenarioReturnResult };
type PersonalResult = { scenario: Scenario; computed: ScenarioReturnResult };

// Walk a corp scenario's overrides, parse intercorp.<receiverId>.<field>
// keys, return one IntercorpDistribution per receiver. Mirrors
// `ownerCompPlansForCorp` for consistency.
function intercorpDistributionsForCorp(
  scenario: Scenario,
  payerCorpEntityId: number,
  overrides: Record<string, unknown>,
): IntercorpDistribution[] {
  const byReceiver: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(overrides)) {
    const m = k.match(INTERCORP_RE);
    if (!m) continue;
    const receiverId = m[1];
    const field = m[2];
    const numericValue = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(numericValue)) continue;
    byReceiver[receiverId] = {
      ...(byReceiver[receiverId] ?? {}),
      [field]: numericValue,
    };
  }
  return Object.entries(byReceiver).map(([receiverId, fields]) => ({
    payerCorpScenarioId: scenario.id,
    payerCorpEntityId,
    receiverCorpEntityId: Number(receiverId),
    eligible: D(String(fields.eligible ?? '0')),
    nonEligible: D(String(fields.nonEligible ?? '0')),
    capital: D(String(fields.capital ?? '0')),
    // P11b T6: ownership% (0..100) drives GRIP designation in the router.
    // Default 100 when unset — matches the common sole-shareholder holdco case.
    ownershipPercent: D(String(fields.ownershipPercent ?? '100')),
  }));
}

// Walk a corp scenario's overrides, parse ownerComp.<shareholderId>.<field>
// keys, return one OwnerCompPlan per shareholder. Caller folds them across
// every corp in the plan before handing to the integration router.
function ownerCompPlansForCorp(
  scenario: Scenario,
  overrides: Record<string, unknown>,
): OwnerCompPlan[] {
  const byShareholder: Record<string, Record<string, number>> = {};
  for (const [k, v] of Object.entries(overrides)) {
    const m = k.match(OWNER_COMP_RE);
    if (!m) continue;
    const shareholderId = m[1];
    const field = m[2];
    const numericValue = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(numericValue)) continue;
    byShareholder[shareholderId] = {
      ...(byShareholder[shareholderId] ?? {}),
      [field]: numericValue,
    };
  }
  return Object.entries(byShareholder).map(([shareholderId, fields]) => ({
    corpScenarioId: scenario.id,
    shareholderEntityId: Number(shareholderId),
    salary: D(String(fields.salary ?? '0')),
    bonus: D(String(fields.bonus ?? '0')),
    eligibleDividend: D(String(fields.eligibleDividend ?? '0')),
    nonEligibleDividend: D(String(fields.nonEligibleDividend ?? '0')),
    capitalDividend: D(String(fields.capitalDividend ?? '0')),
  }));
}

// Build the router inputs by walking computed corp results: one
// CorpReturnSummary per corp (for GRIP / CDA caps) and N OwnerCompPlan rows.
// Also derives a plan from the corp's actual dividend ledger when an owner is
// linked and no manual ownerComp plan already covers that shareholder.
function buildRouterInputs(
  corp: CorpResult[],
  corpBaseFactsByScenarioId: Map<number, CorpTaxYearFacts>,
  entityById: Map<number, Entity>,
): { ownerCompPlans: OwnerCompPlan[]; corpReturns: CorpReturnSummary[] } {
  const ownerCompPlans: OwnerCompPlan[] = [];
  const corpReturns: CorpReturnSummary[] = [];
  for (const { scenario, computed } of corp) {
    const totals = computed.totals as Record<string, unknown>;
    corpReturns.push({
      corpScenarioId: scenario.id,
      gripEnding: D(String(totals.gripEnding ?? '0')),
      cdaEnding: D(String(totals.cdaEnding ?? '0')),
      // Engine doesn't expose retained earnings as a totals field; router doesn't
      // enforce against it for v1. Placeholder D('0') is intentional — flagged in
      // the plan's "risks / out of scope" section.
      retainedEarningsAfter: D('0'),
    });
    const manualPlans = ownerCompPlansForCorp(scenario, scenario.overrides as Record<string, unknown>);
    ownerCompPlans.push(...manualPlans);

    // Derive a plan from the corp's actual dividend ledger when an owner is
    // linked and no manual ownerComp plan already covers that shareholder.
    const ownerId = entityById.get(scenario.entityId)?.ownerEntityId ?? null;
    if (ownerId != null && !manualPlans.some((p) => p.shareholderEntityId === ownerId)) {
      const facts = corpBaseFactsByScenarioId.get(scenario.id);
      if (facts) {
        // A dividend classified on both legs of its transfer is already on the
        // recipient's T1; only the rest is left to route.
        const unreported = facts.dividendsPaid.filter((d) => !d.onPersonalReturn);
        const eligibleDividend = sumD(
          unreported.filter((d) => d.kind === 'eligible').map((d) => d.amount),
        );
        const nonEligibleDividend = sumD(
          unreported.filter((d) => d.kind === 'non_eligible').map((d) => d.amount),
        );
        if (eligibleDividend.greaterThan(0) || nonEligibleDividend.greaterThan(0)) {
          ownerCompPlans.push({
            corpScenarioId: scenario.id,
            shareholderEntityId: ownerId,
            salary: D(0),
            bonus: D(0),
            eligibleDividend,
            nonEligibleDividend,
            capitalDividend: D(0),
          });
        }
      }
    }
  }
  return { ownerCompPlans, corpReturns };
}

// Merge router output into the personal facts. The router emits a single
// per-source aggregate per addition kind, so we append at most one row per
// call. Routed salary rides `employmentIncomeAdditions` (NOT a plain
// `employmentIncome` row) so buildT1 adds it on top of L10100 even when T4
// slips exist — the slip-preference dedup would otherwise silently discard it.
// spouseRouter pension-split shifts fold into `pensionIncome`: a split is
// pension income (L11600 in / L21000 out), not employment — routing it through
// L10100 manufactured phantom CPP/EI (and negative EI on large transfer-outs).
function applyAdditionsAndShifts(
  baseFacts: TaxYearFacts,
  additions: PersonalAdditions | null,
  shift: SpouseShift | null,
): TaxYearFacts {
  const factsPlus: TaxYearFacts = { ...baseFacts };

  if (additions && additions.employmentIncome.greaterThan(0)) {
    factsPlus.employmentIncomeAdditions = [
      ...(factsPlus.employmentIncomeAdditions ?? []),
      {
        source: 'integration:routed-salary',
        amount: additions.employmentIncome,
        cadAmount: additions.employmentIncome,
      },
    ];
  }
  if (shift) {
    const net = shift.pensionSplitTransferIn.minus(shift.pensionSplitTransferOut);
    if (!net.isZero()) {
      factsPlus.pensionIncome = (baseFacts.pensionIncome ?? D('0')).plus(net);
    }
  }

  if (additions) {
    if (additions.eligibleDividends.greaterThan(0)) {
      factsPlus.eligibleDividends = [
        ...factsPlus.eligibleDividends,
        {
          source: 'integration:routed-eligible-div',
          amount: additions.eligibleDividends,
          cadAmount: additions.eligibleDividends,
        },
      ];
    }
    if (additions.nonEligibleDividends.greaterThan(0)) {
      factsPlus.nonEligibleDividends = [
        ...factsPlus.nonEligibleDividends,
        {
          source: 'integration:routed-non-eligible-div',
          amount: additions.nonEligibleDividends,
          cadAmount: additions.nonEligibleDividends,
        },
      ];
    }
  }
  // Note: capitalDividendsReceived are tax-free pass-through — surface on the
  // integration output but do not inject into T1 (no taxable line).
  return factsPlus;
}

// Personal scenarios with routed additions or spouse shifts skip the
// scenario_returns cache — see file-level cache-behavior note. Build T1
// directly with the integrated facts and synthesize a ComputeScenarioResult
// around the engine output.
function computeIntegratedPersonalFromFacts(
  scenario: Scenario,
  factsPlus: TaxYearFacts,
): ComputeScenarioResult {
  const engineReturn = buildT1(factsPlus, ratesFor(scenario.year));
  // Sentinel hash — integrated result is plan-scoped, not cached.
  return {
    result: synthesizeScenarioReturn(scenario.id, engineReturn, 'household-integrated'),
    facts: factsPlus,
  };
}

// Inject intercorpRouter-emitted received-dividend IncomeItems and/or
// associated-group AAII into a corp's resolved facts before T2.
//
// Capital divs are tax-free pass-through — surfaced on the `intercorp` output
// but not added to taxable investment income.
//
// P11b T6: when `received` is non-null, stamps `openingGripBoost` from the
// router so the engine adds the routed GRIP designation (Σ eligible ×
// ownership%/100) to gripEnding.
//
// P11b T8: when `groupAaii` is non-null, stamps `facts.groupAaii` so the
// engine's SBD grind uses the group total (s.125(5.1)) instead of the per-corp
// AAII. The group-aware path is reached even when `received` is null — that's
// the Opco case in the canonical Opco+Holdco group: Opco pays dividends OUT
// (not a receiver) but still needs the group-wide grind applied to its SBD.
function buildIntegratedCorpFacts(
  baseFacts: CorpTaxYearFacts,
  received: CorpReceivedDivs | null,
  groupAaii: Decimal | null,
): CorpTaxYearFacts {
  let facts: CorpTaxYearFacts = baseFacts;
  if (received) {
    facts = {
      ...facts,
      investmentIncome: {
        ...facts.investmentIncome,
        eligibleDividends: [
          ...facts.investmentIncome.eligibleDividends,
          ...received.eligibleDividends,
        ],
        nonEligibleDividends: [
          ...facts.investmentIncome.nonEligibleDividends,
          ...received.nonEligibleDividends,
        ],
      },
      openingGripBoost: received.gripBoost,
    };
  }
  if (groupAaii) {
    facts = { ...facts, groupAaii };
  }
  return facts;
}

// Corp scenarios with any plan-scoped injection (received intercorp divs OR
// group AAII) skip the scenario_returns cache because the merged facts depend
// on plan-wide state (which corps are linked + their `intercorp.*` overrides +
// which corps share an associatedGroupId). Build T2 directly with the merged
// facts and synthesize a ComputeCorpScenarioResult around the engine output.
//
// Sentinel `factsHash` is `'household-intercorp'` for backward compatibility
// with intercorpE2E / computeHouseholdPlan tests — the same sentinel covers
// both intercorp-receiver and group-AAII bypass paths since both reasons
// share the same cache-skipping rationale.
function computeIntegratedCorp(
  scenario: Scenario,
  baseFacts: CorpTaxYearFacts,
  received: CorpReceivedDivs | null,
  groupAaii: Decimal | null,
): ComputeCorpScenarioResult {
  const factsPlus = buildIntegratedCorpFacts(baseFacts, received, groupAaii);
  const engineReturn = buildT2(
    factsPlus,
    ratesFor(Number(factsPlus.fiscalYear.startDate.slice(0, 4))),
  );
  return {
    result: synthesizeScenarioReturn(scenario.id, engineReturn, 'household-intercorp'),
    facts: factsPlus,
  };
}

/**
 * Orchestrator for a HouseholdPlan: loads the plan, partitions linked scenarios
 * by entity kind, runs the intercorp router (cross-corp dividend flow), then
 * computes corp scenarios (corps receiving routed divs build T2 directly with
 * the injected received-div facts; others use the cached path), extracts
 * ownerComp plans from corp overrides, runs the integration router to derive
 * per-shareholder additions, runs the spouseRouter to derive cross-spouse
 * pension-split shifts, then computes each personal scenario with both flows
 * injected into its facts.
 *
 * Cache behavior — intentional asymmetry vs `computeScenario` / `computeCorpScenario`:
 *  - Corp scenarios with NO plan-scoped injection (no routed intercorp divs
 *    AND not in an associated group) go through `computeCorpScenario`, which
 *    uses the `scenario_returns` cache keyed on (scenarioId, factsHash).
 *  - Corp scenarios with ANY plan-scoped injection (received intercorp divs
 *    OR associated-group AAII rollup) skip the cache and call `buildT2`
 *    directly — the merged facts depend on plan-wide state (which other
 *    corps are linked, their `intercorp.*` overrides, and which corps share
 *    an `associatedGroupId`) so the facts hash wouldn't capture it.
 *    `computed.cached` is always false; the `factsHash` sentinel is
 *    `'household-intercorp'` for both reasons (chosen for backward
 *    compatibility with the P11a sentinel).
 *  - Personal scenarios with NO routed additions AND no spouse shifts use the
 *    cache via `computeScenario` (cheap, deterministic on facts).
 *  - Personal scenarios WITH integration additions OR spouse shifts skip the
 *    cache and call `buildT1` directly because the integrated facts depend on
 *    plan-wide inputs (which corp scenarios are linked, their ownerComp
 *    overrides, and the spouse's pensionSplit override). Caching that result
 *    would require keying on plan_id + every linked scenario; P9 may add
 *    plan-scoped caching when performance demands it. Returned
 *    `computed.cached` is always false in this branch.
 *
 * Router output shape (P10 choice): `spouse` lives parallel to `integration`
 * on the result. Each router keeps its own `warnings` array so callers can
 * attribute the source; a UI that wants a single warning list can concat
 * `integration.warnings.concat(spouse.warnings.map(...))`.
 */
export async function computeHouseholdPlan(
  planId: number,
): Promise<HouseholdPlanComputeResult> {
  const plan = await HouseholdPlan.findByPk(planId);
  if (!plan) throw new Error(`household plan id=${planId} not found`);

  const scenarios = await Scenario.findAll({ where: { householdPlanId: planId } });
  if (scenarios.length === 0) {
    return {
      planId,
      corp: [],
      personal: [],
      intercorp: { byReceiverEntityId: {}, warnings: [] },
      integration: { byShareholder: {}, warnings: [] },
      spouse: { byEntityId: {}, warnings: [] },
    };
  }

  // Partition by entity kind. Single Entity query covers all linked scenarios.
  const entityIds = Array.from(new Set(scenarios.map((s) => s.entityId)));
  const entities = await Entity.findAll({ where: { id: entityIds } });
  const entityKindById = new Map(entities.map((e) => [e.id, e.kind]));
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const corpScenarios = scenarios.filter((s) => entityKindById.get(s.entityId) === 'corp');
  const personalScenarios = scenarios.filter(
    (s) => entityKindById.get(s.entityId) === 'personal',
  );

  // 1. Pre-resolve every corp scenario's facts. The intercorp router needs
  //    access to each payer's resolved `intercorp.*` overrides (parsed from
  //    scenario.overrides directly — the overrides map is the source of truth
  //    for distributions, not the resolved facts). We also reuse these
  //    baseFacts when building T2 for receivers, avoiding a re-resolve.
  const corpBaseFactsByScenarioId = new Map<number, CorpTaxYearFacts>();
  await Promise.all(
    corpScenarios.map(async (s) => {
      corpBaseFactsByScenarioId.set(s.id, await resolveCorpScenario(s.id));
    }),
  );

  // 2. Run the intercorp router to emit per-receiver-corp received-div
  //    additions + warnings (receiver-not-in-plan / self-loop). Build the
  //    distribution list by walking each payer corp scenario's overrides for
  //    intercorp.<receiverId>.<field> keys.
  const corpEntityIdsInPlan = new Set<number>(corpScenarios.map((s) => s.entityId));
  const distributions: IntercorpDistribution[] = [];
  for (const s of corpScenarios) {
    distributions.push(
      ...intercorpDistributionsForCorp(
        s,
        s.entityId,
        s.overrides as Record<string, unknown>,
      ),
    );
  }
  const intercorp = intercorpRouter({ distributions, corpEntityIdsInPlan });

  // 2b. P11b T8: roll up per-corp AAII into group-wide AAII for any associated
  //     group spanning two or more corps in this plan. The map is keyed by
  //     `associatedGroupId` and is consumed in step 3 when injecting
  //     `facts.groupAaii` into the engine. Corps whose entity has a null
  //     `associatedGroupId` are not in any group and are skipped — they use
  //     their own per-corp AAII for the SBD grind.
  //
  //     Rates are year-dependent; in a multi-year plan each fiscal year would
  //     ideally have its own rate table. v1 assumes all corps in a group share
  //     a fiscal year (the same assumption embedded in the rest of the
  //     orchestrator); we use the first corp's start-year for rate lookup.
  //     Multi-year-group support is deferred — flagged in plan risks.
  const corpFactsByEntityId = new Map<number, CorpTaxYearFacts>();
  for (const s of corpScenarios) {
    const facts = corpBaseFactsByScenarioId.get(s.id);
    if (facts) corpFactsByEntityId.set(s.entityId, facts);
  }
  const firstCorpFacts = corpScenarios.length > 0
    ? corpBaseFactsByScenarioId.get(corpScenarios[0].id)
    : undefined;
  const groupAaiiRates = firstCorpFacts
    ? ratesFor(Number(firstCorpFacts.fiscalYear.startDate.slice(0, 4)))
    : null;
  const groupAaiiByGroupId = groupAaiiRates
    ? computeGroupAaii(corpFactsByEntityId, entityById, groupAaiiRates)
    : new Map<string, Decimal>();

  // 3. Compute corp scenarios. Cache-bypass path is taken when EITHER the corp
  //    receives routed intercorp dividends OR the corp is in an associated
  //    group with a non-null `groupAaii` rollup. Both injections feed into the
  //    same `computeIntegratedCorp` helper. Plain corps (no group, no received
  //    divs) take the cached `computeCorpScenario` path.
  const corp = await Promise.all(
    corpScenarios.map<Promise<CorpResult>>(async (s) => {
      const received = intercorp.byReceiverEntityId[s.entityId] ?? null;
      const entity = entityById.get(s.entityId);
      const groupId = entity?.associatedGroupId ?? null;
      const groupAaii = groupId ? groupAaiiByGroupId.get(groupId) ?? null : null;
      if (received || groupAaii) {
        const baseFacts = corpBaseFactsByScenarioId.get(s.id)!;
        return {
          scenario: s,
          // `.result` only: the plan is serialised wholesale by
          // GET /api/tax/household-plans/:id/compute, and the computation's `facts`
          // are an engine input, not part of the API contract.
          computed: computeIntegratedCorp(s, baseFacts, received, groupAaii).result,
        };
      }
      return {
        scenario: s,
        computed: (await computeCorpScenario(s.id)).result,
      };
    }),
  );

  // 4. Run the integration router over the corp outputs to derive per-
  //    shareholder additions + GRIP / CDA cap warnings.
  const integration = integrationRouter(
    buildRouterInputs(corp, corpBaseFactsByScenarioId, entityById),
  );

  // 5. Pre-resolve facts for every personal scenario (one resolve per scenario;
  //    reused by both the spouseRouter input + the T1 build below).
  const resolvedPersonalFacts = new Map<number, TaxYearFacts>();
  for (const ps of personalScenarios) {
    resolvedPersonalFacts.set(ps.id, await resolveScenario(ps.id));
  }

  // 6. Build spouseRouter inputs and run it. `pensionSplitTransferOut` comes
  //    from `facts.pensionSplit?.transferAmount` (stamped by the override
  //    key); `spouseEntityId` comes from the Entity row.
  const spouseInputs: SpouseRouterPersonalInput[] = personalScenarios.map((ps) => {
    const facts = resolvedPersonalFacts.get(ps.id)!;
    const transferOut: Decimal = facts.pensionSplit?.transferAmount ?? D('0');
    return {
      scenarioId: ps.id,
      entityId: ps.entityId,
      spouseEntityId: entityById.get(ps.entityId)?.spouseEntityId ?? null,
      pensionSplitTransferOut: transferOut,
    };
  });
  const spouse = spouseRouter(spouseInputs);

  // 7. Compute personal scenarios. If integration additions OR spouse shifts
  //    apply, inject them as IncomeItems and run buildT1 directly (skipping
  //    the scenario_returns cache — see header comment). Otherwise fall back
  //    to the standard cache path via computeScenario.
  const personal: PersonalResult[] = [];
  for (const ps of personalScenarios) {
    const additions = integration.byShareholder[ps.entityId] ?? null;
    const shift = spouse.byEntityId[ps.entityId] ?? null;
    if (additions === null && shift === null) {
      personal.push({ scenario: ps, computed: (await computeScenario(ps.id)).result });
      continue;
    }
    const baseFacts = resolvedPersonalFacts.get(ps.id)!;
    const factsPlus = applyAdditionsAndShifts(baseFacts, additions, shift);
    personal.push({
      scenario: ps,
      computed: computeIntegratedPersonalFromFacts(ps, factsPlus).result,
    });
  }

  return { planId, corp, personal, intercorp, integration, spouse };
}
