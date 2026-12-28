import React from 'react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { ToastProvider } from '@/components/ui/toast'
import { getJson } from '../lib/api'
import { upcomingRange } from '../lib/calendarMonth'
import type { CalendarEvent } from '../types/api'
import { CalendarPage } from './CalendarPage'

// Mock the data layer at the api module level (same pattern as LifestyleInflationPage.test.tsx).
// CalendarPage calls getJson('/api/calendar/events?...') twice (month window + upcoming 14-day)
// and getJson('/api/accounts') once. We branch on the URL substring to serve the correct shape.
vi.mock('../lib/api', () => ({
  getJson: vi.fn((url: string) => {
    if ((url as string).includes('/api/accounts')) {
      return Promise.resolve([
        {
          id: 1,
          name: 'Chequing',
          owner: 'me',
          householdId: null,
          ownerUserId: null,
          visibility: 'shared' as const,
          accountType: 'chequing' as const,
          shortCode: null,
          defaultCurrency: 'CAD',
          closedAt: null,
        },
      ])
    }
    // /api/calendar/events?... — serve a couple of events for both the month
    // window fetch and the upcoming-14-day fetch.
    return Promise.resolve({
      from: '2026-06-01',
      to: '2026-06-30',
      events: [
        {
          id: 101,
          eventDate: '2026-06-20',
          type: 'expense' as const,
          kindLabel: 'Expense',
          categoryColor: 'rose',
          name: 'Rent',
          amount: '2000',
          currency: 'CAD',
          status: 'planned' as const,
          anchorDate: '2026-06-20',
          recurrenceRule: null,
          accountId: null,
          linkedTransactionId: null,
          notes: null,
        },
        {
          id: 102,
          eventDate: '2026-06-25',
          type: 'income' as const,
          kindLabel: 'Income',
          categoryColor: 'emerald',
          name: 'Paycheque',
          amount: '5000',
          currency: 'CAD',
          status: 'planned' as const,
          anchorDate: '2026-06-25',
          recurrenceRule: null,
          accountId: null,
          linkedTransactionId: null,
          notes: null,
        },
      ],
    })
  }),
  postJson: vi.fn(() => Promise.resolve({})),
  putJson: vi.fn(() => Promise.resolve({})),
  deleteReq: vi.fn(() => Promise.resolve(undefined)),
}))

function renderPage() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <CalendarPage />
      </ToastProvider>
    </MemoryRouter>,
  )
}

describe('CalendarPage', () => {
  it('renders the page heading', async () => {
    renderPage()
    expect(
      await screen.findByRole('heading', { name: /financial calendar/i, level: 1 }),
    ).toBeInTheDocument()
  })

  it('renders the Month and List view tabs', async () => {
    renderPage()
    // Tabs component renders tab triggers with role="tab"
    expect(await screen.findByRole('tab', { name: /^month$/i })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^list$/i })).toBeInTheDocument()
  })

  it('renders the Next 14 days summary card heading', async () => {
    renderPage()
    // UpcomingSummaryCard renders an h2 with "Next 14 days"
    expect(await screen.findByRole('heading', { name: /next 14 days/i, level: 2 })).toBeInTheDocument()
  })

  it('renders the upcoming summary stat labels', async () => {
    renderPage()
    // Each stat tile names its currency, as on Money leaks and Subscriptions.
    expect(await screen.findByText('Expected in (CAD)')).toBeInTheDocument()
    expect(screen.getByText('Expected out (CAD)')).toBeInTheDocument()
    expect(screen.getByText('Net (CAD)')).toBeInTheDocument()
  })

  it('shows an error with Retry (not "Nothing planned" / $0 stats) when the 14-day fetch fails', async () => {
    const { from, to } = upcomingRange()
    const original = vi.mocked(getJson).getMockImplementation()!
    vi.mocked(getJson).mockImplementation(((url: string) => {
      if (url.includes(`from=${from}&to=${to}`)) {
        return Promise.reject(new Error('HTTP 500'))
      }
      return original(url)
    }) as typeof getJson)
    try {
      renderPage()
      const title = await screen.findByText("Couldn't load the next 14 days")
      expect(title.closest('[role="alert"]')).not.toBeNull()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(screen.queryByText('Nothing planned in the next two weeks.')).toBeNull()
      expect(screen.queryByText(/expected in/i)).toBeNull()
    } finally {
      vi.mocked(getJson).mockImplementation(original)
    }
  })

  it('marks the date that was opened, not the start of the series', async () => {
    const original = vi.mocked(getJson).getMockImplementation()!
    vi.mocked(getJson).mockImplementation((async (url: string) => {
      const res = (await original(url)) as { events?: object[] }
      if (!res.events) return res
      const recurring = { anchorDate: '2026-01-20', recurrenceRule: 'FREQ=MONTHLY' }
      return { ...res, events: [{ ...res.events[0], ...recurring }] }
    }) as typeof getJson)
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      renderPage()
      await userEvent.click(await screen.findByRole('tab', { name: /^list$/i }))
      await userEvent.click(await screen.findByRole('button', { name: /edit/i }))
      const dialog = await screen.findByRole('dialog')
      await userEvent.selectOptions(within(dialog).getByLabelText('Status'), 'skipped')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }))

      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toMatchObject({
        status: 'skipped',
        occurrenceDate: '2026-06-20',
      })
    } finally {
      vi.unstubAllGlobals()
      vi.mocked(getJson).mockImplementation(original)
    }
  })

  describe('next-14-days totals', () => {
    type EventOverrides = Partial<CalendarEvent> & Pick<CalendarEvent, 'name' | 'amount'>

    /** Render with these events in every calendar window; return a stat's text. */
    async function renderWithEvents(events: EventOverrides[]) {
      const original = vi.mocked(getJson).getMockImplementation()!
      vi.mocked(getJson).mockImplementation(((url: string) => {
        if (!url.includes('/api/calendar/events')) return original(url)
        return Promise.resolve({
          from: '2026-06-01',
          to: '2026-06-30',
          events: events.map((ev, i) => ({
            id: i + 1,
            eventDate: '2026-06-20',
            type: 'expense',
            kindLabel: 'Expense',
            categoryColor: 'rose',
            currency: 'CAD',
            status: 'planned',
            anchorDate: '2026-06-20',
            recurrenceRule: null,
            accountId: null,
            linkedTransactionId: null,
            notes: null,
            ...ev,
          })),
        })
      }) as typeof getJson)
      onTestFinished(() => {
        vi.mocked(getJson).mockImplementation(original)
      })
      renderPage()
      await screen.findByText(/ahead\.|Nothing planned in the next two weeks\./)
      return (label: string) =>
        screen.getByText(label).closest('[data-slot="stat-card"]')?.textContent?.replace(label, '')
    }

    it('counts only what is still planned: not paid, skipped, ignored or cancelled events', async () => {
      const stat = await renderWithEvents([
        { name: 'Rent', amount: '2000', status: 'posted' },
        { name: 'Hotel', amount: '1000', currency: 'USD' },
        { name: 'Trip', amount: '500', status: 'skipped' },
        { name: 'Gym', amount: '50', status: 'cancelled' },
        { name: 'Old bill', amount: '70', status: 'ignored' },
      ])
      expect(screen.getByText('1 event ahead.')).toBeInTheDocument()
      expect(stat('Expected out (USD)')).toBe('US$1,000.00')
      expect(stat('Net (USD)')).toBe('-US$1,000.00')
      expect(screen.queryByText(/\(CAD\)/)).toBeNull()
    })

    it('totals each currency separately instead of adding them up', async () => {
      const stat = await renderWithEvents([
        { name: 'Hotel', amount: '1000', currency: 'USD' },
        { name: 'Rent', amount: '2000' },
        { name: 'Pay', amount: '5000', type: 'income' },
      ])
      expect(stat('Expected in (CAD)')).toBe('$5,000.00')
      expect(stat('Expected out (CAD)')).toBe('$2,000.00')
      expect(stat('Net (CAD)')).toBe('$3,000.00')
      expect(stat('Expected in (USD)')).toBe('US$0.00')
      expect(stat('Expected out (USD)')).toBe('US$1,000.00')
      expect(stat('Net (USD)')).toBe('-US$1,000.00')
    })

    it('reads as nothing planned when every event is already paid', async () => {
      const stat = await renderWithEvents([{ name: 'Rent', amount: '2000', status: 'posted' }])
      expect(screen.getByText('Nothing planned in the next two weeks.')).toBeInTheDocument()
      expect(stat('Expected out (CAD)')).toBe('$0.00')
    })
  })
})
