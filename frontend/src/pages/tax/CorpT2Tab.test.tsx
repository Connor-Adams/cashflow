import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

void React

type ScenarioRow = Record<string, unknown> & { id: number; kind: string }
let scenarioRows: ScenarioRow[] = []
const scenarioYears: number[] = []
const create = vi.fn()
const patchJson = vi.fn()
const corpEntity: Record<string, unknown> = { id: 7, kind: 'corp', legalName: 'Acme Inc', associatedGroupId: null }

vi.mock('../../hooks/useTaxEntities', () => ({
  useTaxEntities: () => ({
    entities: [corpEntity],
    error: null,
    reload: vi.fn(),
  }),
}))
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  patchJson: (...args: unknown[]) => patchJson(...args),
}))
vi.mock('../../hooks/useCorpScenarios', () => ({
  useCorpScenarios: (_entityId: number, year: number) => {
    scenarioYears.push(year)
    return {
      scenarios: scenarioRows,
      loading: false,
      error: null,
      reload: vi.fn(),
      create,
      patch: vi.fn(),
      fork: vi.fn(),
      remove: vi.fn(),
      projectNextYear: vi.fn(),
    }
  },
}))
vi.mock('../../hooks/useCorpScenarioDetail', () => ({
  useCorpScenarioDetail: (id: number | null) => {
    const scenario = scenarioRows.find((s) => s.id === id)
    return {
      data: scenario
        ? { scenario, computed: { lines: [], totals: {}, warnings: [], cached: false, computedAt: '2026-06-01T00:00:00Z' } }
        : null,
      error: null, loading: false, reload: vi.fn(),
    }
  },
}))
vi.mock('../../hooks/useCorpScenarioChain', () => ({
  useCorpScenarioChain: () => ({ data: [], error: null, loading: false, reload: vi.fn() }),
}))

import { CorpT2Tab } from './CorpT2Tab'

describe('CorpT2Tab', () => {
  beforeEach(() => {
    scenarioYears.length = 0
    scenarioRows = []
    create.mockReset()
    patchJson.mockReset()
    corpEntity.personalServicesBusinessYears = [2024]
  })

  it('loads scenarios for the page year and follows it when it changes', () => {
    create.mockResolvedValue({})
    const { rerender } = render(<CorpT2Tab supportedYears={[2024, 2025, 2026, 2027]} year={2025} />)
    // Not the calendar year: the tab used to default to it and ignore the picker.
    expect(scenarioYears).toEqual(scenarioYears.map(() => 2025))
    rerender(<CorpT2Tab supportedYears={[2024, 2025, 2026, 2027]} year={2024} />)
    expect(scenarioYears.at(-1)).toBe(2024)
  })

  it('attempts the starter scenario once and shows the error when it fails', async () => {
    create.mockRejectedValue(new Error('boom'))
    render(<CorpT2Tab supportedYears={[2024, 2025, 2026, 2027]} year={2025} />)
    expect(await screen.findByText(/Failed to create a starter scenario: boom/)).toBeInTheDocument()
    await new Promise((r) => setTimeout(r, 50))
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('toggles personal services business for the page year only', async () => {
    create.mockResolvedValue({})
    patchJson.mockResolvedValue({})
    render(<CorpT2Tab supportedYears={[2024, 2025, 2026, 2027]} year={2025} />)
    const box = screen.getByRole('checkbox', { name: /Personal services business in 2025/ })
    expect(box).not.toBeChecked()
    fireEvent.click(box)
    await waitFor(() => expect(patchJson).toHaveBeenCalledTimes(1))
    expect(patchJson).toHaveBeenCalledWith('/api/tax/entities/7', {
      personalServicesBusinessYears: [2024, 2025],
    })
  })

  it('shows a flagged year as checked and unticking removes only that year', async () => {
    create.mockResolvedValue({})
    patchJson.mockResolvedValue({})
    corpEntity.personalServicesBusinessYears = [2024, 2025]
    render(<CorpT2Tab supportedYears={[2024, 2025, 2026, 2027]} year={2025} />)
    const box = screen.getByRole('checkbox', { name: /Personal services business in 2025/ })
    expect(box).toBeChecked()
    fireEvent.click(box)
    await waitFor(() => expect(patchJson).toHaveBeenCalledWith('/api/tax/entities/7', {
      personalServicesBusinessYears: [2024],
    }))
  })

  describe('which scenario it opens on', () => {
    const row = (id: number, kind: string, name: string): ScenarioRow => ({
      id, kind, name, parentId: null, entityId: 7, year: 2026, overrides: {}, assumptions: {}, nextYearId: null,
    })

    beforeEach(() => {
      // createdAt order: the projection from 2025 was made last.
      scenarioRows = [
        row(1, 'baseline', 'Baseline'), row(2, 'fork', 'Scratch'), row(3, 'projection_root', 'Projection 2026'),
      ]
    })

    it("shows the year's actuals, not last year's projection", () => {
      render(<CorpT2Tab supportedYears={[2025, 2026, 2027]} year={2026} />)
      expect(screen.getByRole('heading', { level: 3, name: 'Baseline' })).toBeInTheDocument()
      expect(screen.getByText('Actuals')).toBeInTheDocument()
    })

    it('says a projection contains nothing from its own year', () => {
      scenarioRows = [row(3, 'projection_root', 'Projection 2026')]
      render(<CorpT2Tab supportedYears={[2025, 2026, 2027]} year={2026} />)
      expect(screen.getByText('Projection from 2025')).toBeInTheDocument()
      expect(screen.getByText('Contains no transactions from 2026.')).toBeInTheDocument()
      expect(screen.queryByText('projection_root')).toBeNull()
    })
  })
})
