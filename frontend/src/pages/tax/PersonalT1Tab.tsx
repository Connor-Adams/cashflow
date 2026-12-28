import { useCallback, useEffect, useState } from 'react';
import { useTaxEntities } from '../../hooks/useTaxEntities';
import {
  useScenarios, useScenarioDetail, type ScenarioWithComputed, } from '../../hooks/useScenarios';
import { useScenarioChain } from '../../hooks/useScenarioChain';
import { type TaxLineDto } from '../../hooks/useTaxReturn';
import { ScenarioTree } from './scenarios/ScenarioTree';
import { pickDefaultScenarioId, describeProvenance } from './scenarios/provenance';
import { OverrideEditor } from './scenarios/OverrideEditor';
import { ComparisonView } from './scenarios/ComparisonView';
import { YearStripNav } from './scenarios/YearStripNav';
import { useStarterScenario } from './scenarios/useStarterScenario';
import { AssumptionsEditor } from './scenarios/AssumptionsEditor';
import { RrifMinCalc } from './scenarios/RrifMinCalc';
import { fmtCurrency } from './util/format';
import { CompletenessPanel } from './CompletenessPanel';
import { OutlookPanel } from './OutlookPanel';
import { labelForTotal } from './util/labels';
import { TaxLineBreakdownTable } from './components/TaxLineBreakdownTable';
import { ScenarioCompareBar } from './components/ScenarioCompareBar';
import { Button } from '@connor-adams/designsystem'
import { StatCard } from '@connor-adams/designsystem';
import { Card } from '@connor-adams/designsystem'
import { CollapsibleCard } from '@/components/ui/collapsible-card';
import { Alert } from '@connor-adams/designsystem'
import { EmptyState } from '@connor-adams/designsystem'

export interface PersonalT1TabProps {
  year: number;
  /** Years with a tax rate table, i.e. the ones a projection can reach. */
  supportedYears: number[];
  /**
   * Switches the enclosing TaxPage tab. Completeness items whose fix lives on
   * another tab — Classify, Slips — call it; TaxPage owns that state, not this tab.
   *
   * Optional so existing callers and tests need not supply it; a completeness item
   * with a tab destination then simply renders no action, which is the same
   * behaviour as an item with no destination at all.
   */
  onNavigate?: (tab: string) => void;
}

export function PersonalT1Tab({
  year, supportedYears, onNavigate = () => {},
}: PersonalT1TabProps) {
  const { entities, error: entitiesError } = useTaxEntities();

  if (entitiesError) return <p className="error">Failed to load entities: {entitiesError}</p>;
  if (entities === null) return <p className="muted">Loading entities…</p>;

  const personalEntity = entities.find((e) => e.kind === 'personal');
  if (!personalEntity) {
    return (
      <EmptyState
        title="No personal entity yet"
        description="Add a personal entity for this household to start modelling your T1 return."
      />
    );
  }

  return (
    <PersonalT1ScenarioWorkspace
      year={year}
      supportedYears={supportedYears}
      entityId={personalEntity.id}
      onNavigate={onNavigate}
    />
  );
}

interface WorkspaceProps {
  year: number;
  supportedYears: number[];
  entityId: number;
  onNavigate: (tab: string) => void;
}

function PersonalT1ScenarioWorkspace({
  year: yearProp, supportedYears, entityId, onNavigate,
}: WorkspaceProps) {
  // Local `selectedYear` overlays the prop so the YearStripNav can pivot to a
  // chained year (year+1 projection, etc.) without round-tripping through
  // TaxPage's year selector. When the prop changes (user picks a year in the
  // top-level selector) we re-seed local state to match.
  const [selectedYear, setSelectedYear] = useState(yearProp);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [compareIds, setCompareIds] = useState<number[]>([]);
  // A new page year is a different scenario list: drop the old year's selection
  // and compare set too, or last year's scenario stays on screen.
  useEffect(() => {
    setSelectedYear(yearProp);
    setActiveId(null);
    setCompareIds([]);
  }, [yearProp]);

  const {
    scenarios,
    loading,
    error,
    create,
    patch,
    fork,
    remove,
    projectNextYear,
  } = useScenarios(entityId, selectedYear);
  const [isProjecting, setIsProjecting] = useState(false);

  // The POST handler auto-creates the baseline as parent + a fork named
  // "Scratch" as the leaf.
  const createStarter = useCallback(() => create({ name: 'Scratch', overrides: {} }), [create]);
  const starterError = useStarterScenario({
    key: `${entityId}:${selectedYear}`,
    loading,
    empty: scenarios.length === 0,
    create: createStarter,
  });

  // Select the year's actuals so the detail pane has content as soon as the
  // bootstrap POST resolves. This used to pick the most-recently-created
  // non-baseline scenario, which in prod was a `projection_root` holding no
  // transactions from the year on screen — see `pickDefaultScenarioId`.
  useEffect(() => {
    if (activeId !== null || loading) return;
    const id = pickDefaultScenarioId(scenarios);
    if (id !== null) setActiveId(id);
  }, [activeId, loading, scenarios]);

  // Prune deleted scenarios from the compare set so the comparison view never
  // requests a stale id (the backend would 404 the whole compare).
  useEffect(() => {
    const liveIds = new Set(scenarios.map((s) => s.id));
    setCompareIds((prev) => {
      const filtered = prev.filter((id) => liveIds.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [scenarios]);

  const active = useScenarioDetail(activeId);
  // Walk the multi-year chain forward from whichever scenario is active. The
  // backend resolves to the chain root, so passing any chained scenario id
  // returns the same year-ordered list.
  const chain = useScenarioChain(activeId);

  async function handleProjectNextYear() {
    if (activeId === null) return;
    setIsProjecting(true);
    try {
      const next = await projectNextYear(activeId);
      // Re-key the scenarios query to the new year and select the new
      // projection_root. The chain hook will re-fetch via its own effect once
      // activeId flips.
      setSelectedYear(next.year);
      setActiveId(next.id);
      chain.reload();
    } catch (err: unknown) {
      alert((err as Error).message);
    } finally {
      setIsProjecting(false);
    }
  }

  function handleSelectYear(_year: number, scenarioId: number) {
    // The chain entry carries the canonical year-N scenario id; switching
    // years means swapping both the year key (so useScenarios refetches the
    // right list) and the active scenario id (so the detail pane updates).
    setSelectedYear(_year);
    setActiveId(scenarioId);
  }

  async function handleAssumptionsChange(next: {
    inflation?: number;
    investmentReturn?: number;
  }) {
    if (!active.data) return;
    try {
      // patch's `assumptions` field is typed loosely (Record<string, unknown>);
      // narrow assumption shape is owned by AssumptionsEditor + the projection
      // builders. Cast at the boundary, not throughout the component tree.
      await patch(active.data.scenario.id, {
        assumptions: next as Record<string, unknown>,
      });
      active.reload();
      chain.reload();
    } catch (err: unknown) {
      alert((err as Error).message);
    }
  }

  async function handleForkActive() {
    if (activeId === null) return;
    try {
      const child = await fork(activeId);
      setActiveId(child.id);
    } catch (err: unknown) {
      alert((err as Error).message);
    }
  }

  async function handleDeleteActive() {
    if (activeId === null) return;
    try {
      await remove(activeId);
      setActiveId(null);
    } catch (err: unknown) {
      alert((err as Error).message);
    }
  }

  async function handleOverridesChange(next: Record<string, unknown>) {
    if (!active.data) return;
    try {
      await patch(active.data.scenario.id, { overrides: next });
      active.reload();
    } catch (err: unknown) {
      alert((err as Error).message);
    }
  }

  function toggleCompare(id: number) {
    setCompareIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  if (loading) return <p className="muted">Loading scenarios…</p>;
  if (error) return <p className="error">Failed to load scenarios: {error}</p>;
  if (starterError && scenarios.length === 0) {
    return <p className="error">Failed to create a starter scenario: {starterError}</p>;
  }

  return (
    <div>
      <header className="mb-3">
        <h2>Personal T1 — {selectedYear}</h2>
        <p className="muted">
          Each scenario layers overrides on top of actuals. Edit overrides on the
          right to see recomputed totals; add scenarios to the compare bar to see
          them side-by-side.
        </p>
      </header>
      <div className="mb-3">
        <YearStripNav
          entityId={entityId}
          activeYear={selectedYear}
          activeScenarioId={activeId}
          chain={chain.data ?? []}
          supportedYears={supportedYears}
          onSelectYear={handleSelectYear}
          onProjectNextYear={handleProjectNextYear}
          isProjecting={isProjecting}
        />
        {chain.error && (
          <p className="error mt-1">
            Failed to load year chain: {chain.error}
          </p>
        )}
      </div>
      <div className="flex flex-col md:flex-row gap-6">
        <div className="md:w-64 md:flex-shrink-0">
          <ScenarioTree
            scenarios={scenarios}
            activeId={activeId}
            onSelect={setActiveId}
            onForkActive={handleForkActive}
            onDeleteActive={handleDeleteActive}
          />
        </div>
        <div className="flex-1 min-w-0">
          {activeId === null ? (
            <p className="muted">Select a scenario to view details.</p>
          ) : active.loading ? (
            <p className="muted">Loading scenario…</p>
          ) : active.error ? (
            <p className="error">Failed to load scenario: {active.error}</p>
          ) : active.data ? (
            <ActiveScenarioPanel
              data={active.data}
              onOverridesChange={handleOverridesChange}
              onAssumptionsChange={handleAssumptionsChange}
              onAddToCompare={() => toggleCompare(active.data!.scenario.id)}
              inCompare={compareIds.includes(active.data.scenario.id)}
              onNavigate={onNavigate}
            />
          ) : null}
          {compareIds.length > 0 && (
            <ScenarioCompareBar
              ids={compareIds}
              scenarios={scenarios}
              onRemove={toggleCompare}
              onClear={() => setCompareIds([])}
            />
          )}
          {compareIds.length > 1 && (
            <ComparisonView ids={compareIds} onClose={() => setCompareIds([])} />
          )}
        </div>
      </div>
    </div>
  );
}

interface ActiveScenarioPanelProps {
  /** Switches the enclosing TaxPage tab, for completeness items fixed elsewhere. */
  onNavigate: (tab: string) => void;
  data: ScenarioWithComputed;
  onOverridesChange: (next: Record<string, unknown>) => void;
  onAssumptionsChange: (next: { inflation?: number; investmentReturn?: number }) => void;
  onAddToCompare: () => void;
  inCompare: boolean;
}

function ActiveScenarioPanel({
  data,
  onOverridesChange,
  onAssumptionsChange,
  onAddToCompare,
  inCompare,
  onNavigate,
}: ActiveScenarioPanelProps) {
  const { scenario, computed } = data;
  // Backend serialises Decimal via toJSON → string, matching TaxLineDto. The
  // computed lines come back through `JSON.parse(JSON.stringify(...))` which
  // collapses the Decimal instances to their string form (see computeScenario).
  const lines = (computed.lines ?? []) as TaxLineDto[];
  const provenance = describeProvenance(scenario);
  const isProjection = provenance.isProjection;
  return (
    <div>
      <header className="mb-3 flex items-baseline gap-3">
        <h3 className="m-0">{scenario.name}</h3>
        <span className="muted">{provenance.label}</span>
        {provenance.caveat && <span className="muted">{provenance.caveat}</span>}
        <Button variant="secondary" size="sm" onClick={onAddToCompare} className="ml-auto">
          {inCompare ? '✓ In compare' : '+ Add to compare'}
        </Button>
      </header>
      {isProjection && (
        <div className="mb-3">
          <AssumptionsEditor
            assumptions={scenario.assumptions as { inflation?: number; investmentReturn?: number }}
            onChange={onAssumptionsChange}
          />
        </div>
      )}
      {isProjection && (
        <details className="mb-3 rounded-md border bg-card">
          <summary className="cursor-pointer px-3 py-2 text-sm font-semibold text-foreground">
            RRIF minimum withdrawal calculator
          </summary>
          <div className="px-3 pb-3">
            <RrifMinCalc />
          </div>
        </details>
      )}
      <OverrideEditor overrides={scenario.overrides} onChange={onOverridesChange} />

      {/* Above the total, always. The three prior investigations of "my tax looks
          too low" each ended at incomplete data while this tab rendered a clean
          number, so the number does not appear without its caveat. */}
      {computed.completeness && (
        <CompletenessPanel report={computed.completeness} onNavigate={onNavigate} />
      )}

      {/* Headline */}
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Total payable" value={fmtCurrency(computed.totals.totalPayable)} />
        <StatCard label="Refund / owing" value={fmtCurrency(computed.totals.refundOrOwing)} />
        <StatCard label="Total income" value={fmtCurrency(computed.totals.totalIncome)} />
        <StatCard label="Taxable income" value={fmtCurrency(computed.totals.taxableIncome)} />
      </div>

      {/* Below the total, deliberately: completeness qualifies the number above it,
          this answers what the number means for the next cash obligation. Keyed on
          the scenario's year — the outlook reads actuals, not this scenario's
          overrides. */}
      <OutlookPanel year={scenario.year} />

      {/* All totals, humanized */}
      <Card className="mb-4">
        <h4 className="mb-2 text-sm font-semibold">Computed totals</h4>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {Object.entries(computed.totals).map(([k, v]) => (
            <div key={k} className="flex justify-between">
              <dt className="text-muted-foreground">{labelForTotal(k)}</dt>
              <dd className="tabular-nums">{fmtCurrency(v as string)}</dd>
            </div>
          ))}
        </dl>
        <p className="muted mt-2 text-xs">
          {computed.cached ? 'Cached snapshot' : 'Freshly computed'} at{' '}
          {new Date(computed.computedAt).toLocaleString()}
        </p>
      </Card>

      {computed.warnings.length > 0 && (
        <Alert variant="warning" title="Warnings" className="mb-4">
          <ul className="m-0 list-disc pl-5">
            {computed.warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </Alert>
      )}

      <CollapsibleCard title="Return detail (T1 lines)" defaultOpen={false}>
        <TaxLineBreakdownTable lines={lines} />
      </CollapsibleCard>
    </div>
  );
}
