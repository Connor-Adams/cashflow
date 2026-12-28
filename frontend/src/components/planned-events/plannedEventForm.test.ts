import { describe, expect, it } from 'vitest'
import { forOccurrence } from './plannedEventForm'

describe('forOccurrence', () => {
  const series = { recurrenceRule: 'FREQ=MONTHLY', status: 'planned' as const }

  it('names the date when a recurring event is marked posted or skipped', () => {
    for (const status of ['posted', 'skipped'] as const) {
      expect(forOccurrence({ status }, series, '2026-08-01')).toEqual({
        status,
        occurrenceDate: '2026-08-01',
      })
    }
  })

  it('leaves edits to the whole series, and one-off events, alone', () => {
    const edit = { status: 'planned' as const, amount: 5 }
    expect(forOccurrence(edit, series, '2026-08-01')).toBe(edit)
    const paid = { status: 'posted' as const }
    expect(forOccurrence(paid, { ...series, recurrenceRule: null }, '2026-08-01')).toBe(paid)
    expect(forOccurrence(paid, { ...series, status: 'posted' }, '2026-08-01')).toBe(paid)
  })
})
