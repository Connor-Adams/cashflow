import React from 'react'
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { PerformanceStatsRow } from './PerformanceStatsRow'
import type { PortfolioPerformanceStats } from '../../types/api'

const baseStat = {
  twrPct: 5.5, mwrPct: 6.1, benchmarkTwrPct: 4.0, vsBenchmarkDeltaPct: 1.5,
  startDate: '2026-01-01', endDate: '2026-05-25',
  startValueCad: 1000, endValueCad: 1055, netCashFlowCad: 0,
}

describe('PerformanceStatsRow', () => {
  it('renders 5 preset cards', () => {
    render(<PerformanceStatsRow presetStats={{
      '1M': baseStat, '3M': baseStat, 'YTD': baseStat, '1Y': baseStat, 'All': baseStat,
    }} />)
    expect(screen.getByText('1M')).toBeInTheDocument()
    expect(screen.getByText('3M')).toBeInTheDocument()
    expect(screen.getByText('YTD')).toBeInTheDocument()
    expect(screen.getByText('1Y')).toBeInTheDocument()
    expect(screen.getByText('All')).toBeInTheDocument()
  })

  it('shows TWR with vs-benchmark delta', () => {
    render(<PerformanceStatsRow presetStats={{
      '1M': baseStat, '3M': baseStat, 'YTD': baseStat, '1Y': baseStat, 'All': baseStat,
    }} />)
    expect(screen.getAllByText(/5\.50%/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/\+1\.50/).length).toBeGreaterThan(0)
  })

  const cardFor = (stat: PortfolioPerformanceStats) => {
    render(<PerformanceStatsRow presetStats={{
      '1M': stat, '3M': baseStat, 'YTD': baseStat, '1Y': baseStat, 'All': baseStat,
    }} />)
    return screen.getByText('1M').parentElement as HTMLElement
  }

  it('says a return is not available instead of a green 0%', () => {
    const card = cardFor({ ...baseStat, twrPct: null, benchmarkTwrPct: null, vsBenchmarkDeltaPct: null })
    expect(within(card).getByText('Not available')).not.toHaveClass('text-positive')
    expect(within(card).getByText('vs benchmark: not available')).toBeInTheDocument()
    expect(card).not.toHaveTextContent('0.00%')
  })

  it('keeps a real 0% as a number, with the benchmark not available on its own', () => {
    const card = cardFor({ ...baseStat, twrPct: 0, benchmarkTwrPct: null, vsBenchmarkDeltaPct: null })
    expect(within(card).getByText('0.00%')).toBeInTheDocument()
    expect(within(card).getByText('vs benchmark: not available')).toBeInTheDocument()
  })
})
