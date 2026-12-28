// backend/src/tax/scenarios/scenarioAncestry.ts
import { Scenario } from '../../models';

export const MAX_ANCESTRY_DEPTH = 16;

/**
 * Find or create the baseline scenario for (entityId, year). Baselines are
 * system-generated, always named "Baseline", parentId=null, no overrides.
 *
 * Shared by the personal and corp resolvers — the row shape and idempotency
 * check are identical for both entity kinds.
 */
export async function ensureBaselineScenario(
  entityId: number,
  year: number,
): Promise<Scenario> {
  const existing = await Scenario.findOne({
    where: { entityId, year, kind: 'baseline' },
  });
  if (existing) return existing;
  return Scenario.create({
    parentId: null,
    householdPlanId: null,
    entityId,
    year,
    name: 'Baseline',
    kind: 'baseline',
    overrides: {},
    assumptions: {},
    nextYearId: null,
    notes: null,
  });
}

/**
 * A scenario is linked to a scenario of a different entity.
 *
 * Facts are built from the root of the ancestry, so following such a link would
 * answer with the other entity's income — another household's, if that is whose
 * entity it is. The create route refuses these links; rows written before it did
 * are refused here.
 */
class ScenarioLinkError extends Error {
  /** Read by the terminal error handler, so the message reaches the client. */
  // fallow-ignore-next-line unused-class-member
  readonly status = 409;
  constructor(scenarioId: number, link: 'parent' | 'next-year scenario') {
    super(
      `Scenario ${scenarioId} cannot be computed: its ${link} belongs to a different entity. `
      + 'Delete this scenario and create it again.',
    );
    this.name = 'ScenarioLinkError';
  }
}

/** The scenario's parent, or null at a root. Refuses a parent of another entity. */
export async function loadScenarioParent(child: Scenario): Promise<Scenario | null> {
  if (child.parentId === null) return null;
  const parent = await Scenario.findByPk(child.parentId);
  if (!parent) throw new Error(`parent scenario id=${child.parentId} not found`);
  if (parent.entityId !== child.entityId) throw new ScenarioLinkError(child.id, 'parent');
  return parent;
}

/** The scenario this one was projected into, if any. Refuses another entity's. */
export async function loadNextYearScenario(scenario: Scenario): Promise<Scenario | null> {
  if (scenario.nextYearId === null) return null;
  const next = await Scenario.findByPk(scenario.nextYearId);
  if (next && next.entityId !== scenario.entityId) {
    throw new ScenarioLinkError(scenario.id, 'next-year scenario');
  }
  return next;
}

/**
 * Walk the parentId chain from the given scenario back to its root. Returns a
 * root-first array.
 *
 * A `projection_root` scenario terminates the walk: it acts as a year boundary
 * (its parent lives in a different year so overrides above it must not layer
 * onto the projected facts). Throws on cycles, when the chain exceeds
 * `MAX_ANCESTRY_DEPTH`, or when a parent belongs to a different entity.
 */
export async function loadScenarioAncestry(leafId: number): Promise<Scenario[]> {
  const reverse: Scenario[] = [];
  const seen = new Set<number>();
  let node: Scenario | null = await Scenario.findByPk(leafId);
  if (!node) throw new Error(`scenario id=${leafId} not found while walking ancestry`);
  while (node !== null) {
    if (seen.has(node.id)) {
      throw new Error(`scenario ancestry cycle detected at id=${node.id}`);
    }
    seen.add(node.id);
    if (reverse.length >= MAX_ANCESTRY_DEPTH) {
      throw new Error(`scenario ancestry exceeds max depth ${MAX_ANCESTRY_DEPTH}`);
    }
    reverse.push(node);
    if (node.kind === 'projection_root') break;
    node = await loadScenarioParent(node);
  }
  return reverse.reverse(); // root-first
}
