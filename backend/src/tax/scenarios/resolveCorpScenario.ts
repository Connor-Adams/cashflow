// backend/src/tax/scenarios/resolveCorpScenario.ts
import { Entity } from '../../models';
import { buildCorpFacts } from '../builders/buildCorpFacts';
import { applyOverrides } from './applyOverrides';
import { applyOwnerComp } from './ownerComp';
// projectCorpFactsFromPrevYear is reached through a port (not imported directly)
// to break the resolveCorp<->projectCorp import cycle: projectCorp reaches
// resolveCorpScenario, so this module must not import projectCorp back. The
// corp projector registers itself with the port at module load.
import { projectCorpFactsViaPort } from './projectionPorts';
import { ensureBaselineScenario, loadScenarioAncestry } from './scenarioAncestry';
import type { OverrideMap } from './types';
import type { CorpTaxYearFacts } from '../engine/types';

/**
 * Find or create the baseline scenario for a corp (entityId, year). Baselines
 * use the same row shape for every entity kind, so this is the shared
 * `ensureBaselineScenario` re-exported under the corp-flavoured name existing
 * importers (routes, tests) already use.
 */
export const ensureCorpBaselineScenario = ensureBaselineScenario;

/**
 * Resolve a corp scenario into final `CorpTaxYearFacts` by walking the parent
 * chain from root to leaf, layering each node's override map onto the actuals,
 * then charging any owner-compensation levers to the corporation.
 *
 * Throws if the ancestry exceeds the max depth (cycle detection), if the
 * scenario references an entity that is not `kind: 'corp'`, or if any scenario
 * in the chain references an unknown override key.
 *
 * P8a note: calendar-year fiscal years only. The corp's `fiscalYearEnd` field
 * isn't consulted yet — P8b will adapt for non-calendar fiscal years.
 */
export async function resolveCorpScenario(scenarioId: number): Promise<CorpTaxYearFacts> {
  const ancestry = await loadScenarioAncestry(scenarioId);
  const root = ancestry[0];
  const entity = await Entity.findByPk(root.entityId);
  if (!entity) throw new Error(`entity id=${root.entityId} not found`);
  if (entity.kind !== 'corp') {
    throw new Error(`scenario id=${scenarioId} references entity kind=${entity.kind}, not corp`);
  }
  const baseFacts = root.kind === 'projection_root'
    ? await projectCorpFactsViaPort(root.id)
    : await buildCorpFacts(root.entityId, {
      startDate: `${root.year}-01-01`,
      endDate: `${root.year}-12-31`,
    });
  const overrideChain: OverrideMap[] = ancestry.map((s) => s.overrides as OverrideMap);
  return applyOwnerComp(applyOverrides(baseFacts, overrideChain, 'corp'), {
    ownerEntityId: entity.ownerEntityId,
    salaryIsTotal: overrideChain.some((map) => 'corp.salaryPaid' in map),
  });
}
