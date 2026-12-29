import React from 'react'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { NetWorthPage } from './NetWorthPage'
import {
  updateOpeningBalance,
  useBalanceIntegrity,
  useNetWorthCurrent,
  useNetWorthSeries,
} from '@/hooks/useNetWorth'

// Back the hook mocks with vi.fn so individual tests can override the return
// value (e.g. the loading-skeleton test) and restore the loaded default after.
const loadedCurrent = () => ({
  data: {
      asOf: '2026-05-24',
      baseCurrency: 'CAD',
      total: 152340.12,
      assetsTotal: 154440.12,
      liabilitiesTotal: -2100,
      breakdown: {
        assets: [
          {
            source: 'account',
            accountId: 1,
            label: 'Chq',
            currency: 'CAD',
            native: 5000,
            cadValue: 5000,
            openingBalanceSet: true,
            openingBalance: 1000,
            openingBalanceDate: '2025-12-31',
          },
        ],
        liabilities: [
          {
            source: 'account',
            accountId: 7,
            label: 'Visa',
            currency: 'CAD',
            native: -2100,
            cadValue: -2100,
            openingBalanceSet: true,
            openingBalance: -500,
            openingBalanceDate: null,
          },
        ],
      },
      fxRatesUsed: [],
      partial: false,
      gaps: [],
    },
  loading: false,
  error: null,
  refresh: () => {},
})

const loadedSeries = () => ({
  data: { baseCurrency: 'CAD', granularity: 'monthly', points: [], partial: false, gaps: [] },
  loading: false,
  error: null,
  refresh: () => {},
})

const integrityState = (data: {
  statementsChecked: number
  statementMismatches: Array<Record<string, unknown>>
  undatedOpeningBalances: Array<Record<string, unknown>>
}) => ({ data, loading: false, error: null, refresh: () => {} })

function renderWithIntegrity(data: Parameters<typeof integrityState>[0]) {
  vi.mocked(useBalanceIntegrity).mockReturnValue(integrityState(data) as never)
  render(
    <MemoryRouter>
      <NetWorthPage />
    </MemoryRouter>,
  )
}

const cleanIntegrity = () => ({
  data: { statementsChecked: 0, statementMismatches: [], undatedOpeningBalances: [] },
  loading: false,
  error: null,
  refresh: () => {},
})

vi.mock('@/hooks/useNetWorth', () => ({
  useBalanceIntegrity: vi.fn(() => cleanIntegrity()),
  useNetWorthCurrent: vi.fn(() => loadedCurrent()),
  useNetWorthSeries: vi.fn(() => loadedSeries()),
  updateOpeningBalance: vi.fn(),
}))

describe('NetWorthPage', () => {
  it('renders the headline figure', async () => {
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByText(/152,340/)).toBeInTheDocument())
  })

  it('renders rows for both assets and liabilities', async () => {
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText('Chq')).toBeInTheDocument()
    expect(screen.getByText('Visa')).toBeInTheDocument()
  })

  it('renders the range picker buttons', () => {
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    expect(screen.getByRole('button', { name: '1M' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '3M' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '1Y' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument()
  })

  it('renders skeletons while loading', () => {
    // NetWorthPage shows its skeleton when current.loading && !current.data.
    // Override the hook for this test, then restore the loaded default so the
    // sibling tests above/below keep seeing real data.
    vi.mocked(useNetWorthCurrent).mockReturnValue({
      data: null,
      loading: true,
      error: null,
      refresh: () => {},
    })
    vi.mocked(useNetWorthSeries).mockReturnValue({
      data: null,
      loading: true,
      error: null,
      refresh: () => {},
    })
    try {
      const { container } = render(
        <MemoryRouter>
          <NetWorthPage />
        </MemoryRouter>,
      )
      expect(
        container.querySelectorAll('[data-slot="skeleton"]').length,
      ).toBeGreaterThan(0)
    } finally {
      vi.mocked(useNetWorthCurrent).mockImplementation(() => loadedCurrent())
      vi.mocked(useNetWorthSeries).mockImplementation(() => loadedSeries())
    }
  })

  it('shows the "No accounts yet" EmptyState with an Add an account CTA when there is no data (#799)', () => {
    vi.mocked(useNetWorthCurrent).mockReturnValue({
      data: null,
      loading: false,
      error: null,
      refresh: () => {},
    })
    try {
      render(
        <MemoryRouter>
          <NetWorthPage />
        </MemoryRouter>,
      )
      expect(screen.getByText('No accounts yet')).toBeInTheDocument()
      const cta = screen.getByRole('link', { name: /add an account/i })
      expect(cta).toHaveAttribute('href', '/accounts')
    } finally {
      vi.mocked(useNetWorthCurrent).mockImplementation(() => loadedCurrent())
    }
  })

  it('opening-balance editor PATCHes the new value on save', async () => {
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    const toggle = screen.getByRole('button', { name: /opening balances/i })
    await userEvent.click(toggle)
    const input = await screen.findByLabelText(/opening balance for chq/i)
    await userEvent.clear(input)
    await userEvent.type(input, '2500')
    await userEvent.click(screen.getByRole('button', { name: /save chq/i }))
    expect(updateOpeningBalance).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ openingBalance: 2500 }),
    )
  })

  it('rejects a negative opening balance on an asset account', async () => {
    vi.mocked(updateOpeningBalance).mockClear()
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: /opening balances/i }))
    const input = await screen.findByLabelText(/opening balance for chq/i)
    await userEvent.clear(input)
    await userEvent.type(input, '-100')
    await userEvent.click(screen.getByRole('button', { name: /save chq/i }))
    await waitFor(() =>
      expect(
        screen.getByText(/opening balance for an asset account can't be negative/i),
      ).toBeInTheDocument(),
    )
    expect(updateOpeningBalance).not.toHaveBeenCalled()
  })

  it('allows a negative opening balance on a non-asset (liability) account', async () => {
    vi.mocked(updateOpeningBalance).mockClear()
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: /opening balances/i }))
    const input = await screen.findByLabelText(/opening balance for visa/i)
    await userEvent.clear(input)
    await userEvent.type(input, '-2100')
    await userEvent.click(screen.getByRole('button', { name: /save visa/i }))
    expect(updateOpeningBalance).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ openingBalance: -2100 }),
    )
    expect(
      screen.queryByText(/opening balance for an asset account can't be negative/i),
    ).not.toBeInTheDocument()
  })

  it('allows zero opening balance on an asset account', async () => {
    vi.mocked(updateOpeningBalance).mockClear()
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: /opening balances/i }))
    const input = await screen.findByLabelText(/opening balance for chq/i)
    await userEvent.clear(input)
    await userEvent.type(input, '0')
    await userEvent.click(screen.getByRole('button', { name: /save chq/i }))
    expect(updateOpeningBalance).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ openingBalance: 0 }),
    )
  })

  describe('opening-balance editor', () => {
    async function openEditor() {
      vi.mocked(updateOpeningBalance).mockClear()
      const user = userEvent.setup()
      render(
        <MemoryRouter>
          <NetWorthPage />
        </MemoryRouter>,
      )
      await user.click(screen.getByRole('button', { name: /^opening balances/i }))
      return user
    }

    const amountBox = () => screen.getByLabelText('Opening balance for Chq')
    const dateBox = () => screen.getByLabelText('Opening balance date for Chq')
    const saveButton = () => screen.getByRole('button', { name: 'Save Chq' })

    it('shows the stored balance and date', async () => {
      await openEditor()
      expect(amountBox()).toHaveValue(1000)
      expect(dateBox()).toHaveValue('2025-12-31')
      expect(screen.getByLabelText('Opening balance for Visa')).toHaveValue(-500)
      expect(screen.getByLabelText('Opening balance date for Visa')).toHaveValue('')
    })

    it('has nothing to save until something is edited', async () => {
      const user = await openEditor()
      expect(saveButton()).toBeDisabled()
      await user.click(saveButton())
      expect(updateOpeningBalance).not.toHaveBeenCalled()
    })

    it('treats a blank box as no change, never as 0', async () => {
      const user = await openEditor()
      await user.clear(amountBox())
      expect(saveButton()).toBeDisabled()
      await user.clear(dateBox())
      expect(saveButton()).toBeDisabled()
    })

    it('leaves the date out of an amount edit so the stored date survives', async () => {
      const user = await openEditor()
      await user.clear(amountBox())
      await user.type(amountBox(), '2500')
      await user.click(saveButton())
      expect(updateOpeningBalance).toHaveBeenCalledExactlyOnceWith(1, { openingBalance: 2500 })
    })

    it('can change just the date, even with the amount box blank', async () => {
      const user = await openEditor()
      await user.clear(amountBox())
      fireEvent.change(dateBox(), { target: { value: '2026-01-31' } })
      await user.click(saveButton())
      expect(updateOpeningBalance).toHaveBeenCalledExactlyOnceWith(1, {
        openingBalanceDate: '2026-01-31',
      })
    })

    it('clears only through Clear, after confirming', async () => {
      const user = await openEditor()
      await user.click(screen.getByRole('button', { name: 'Clear Chq' }))
      expect(updateOpeningBalance).not.toHaveBeenCalled()
      const dialog = await screen.findByRole('dialog')
      expect(dialog).toHaveTextContent('$1,000.00')
      expect(dialog).toHaveTextContent('2025-12-31')
      await user.click(within(dialog).getByRole('button', { name: 'Clear balance' }))
      await waitFor(() =>
        expect(updateOpeningBalance).toHaveBeenCalledExactlyOnceWith(1, {
          openingBalance: 0,
          openingBalanceDate: null,
        }),
      )
    })

    it('refreshes the totals, the trend and the balance warnings after a save', async () => {
      const refresh = { current: vi.fn(), series: vi.fn(), integrity: vi.fn() }
      vi.mocked(useNetWorthCurrent).mockImplementation(
        () => ({ ...loadedCurrent(), refresh: refresh.current }) as never,
      )
      vi.mocked(useNetWorthSeries).mockImplementation(
        () => ({ ...loadedSeries(), refresh: refresh.series }) as never,
      )
      vi.mocked(useBalanceIntegrity).mockImplementation(
        () => ({ ...cleanIntegrity(), refresh: refresh.integrity }) as never,
      )
      try {
        const user = await openEditor()
        await user.clear(amountBox())
        await user.type(amountBox(), '2500')
        await user.click(saveButton())
        await waitFor(() => expect(refresh.current).toHaveBeenCalledOnce())
        expect(refresh.series).toHaveBeenCalledOnce()
        expect(refresh.integrity).toHaveBeenCalledOnce()
      } finally {
        vi.mocked(useNetWorthCurrent).mockImplementation(() => loadedCurrent() as never)
        vi.mocked(useNetWorthSeries).mockImplementation(() => loadedSeries() as never)
        vi.mocked(useBalanceIntegrity).mockImplementation(() => cleanIntegrity() as never)
      }
    })

    it('says so when a save fails and keeps what was typed', async () => {
      const user = await openEditor()
      vi.mocked(updateOpeningBalance).mockRejectedValueOnce(new Error('HTTP 500'))
      await user.clear(amountBox())
      await user.type(amountBox(), '2500')
      await user.click(saveButton())
      expect(await screen.findByText(/couldn't save.*HTTP 500/i)).toBeInTheDocument()
      expect(amountBox()).toHaveValue(2500)
    })

    it('shows an unset account as blank, and asks for a date before recording a real zero', async () => {
      const loaded = loadedCurrent()
      Object.assign(loaded.data.breakdown.assets[0], {
        openingBalanceSet: false,
        openingBalance: 0,
        openingBalanceDate: null,
      })
      vi.mocked(useNetWorthCurrent).mockImplementation(() => loaded as never)
      try {
        const user = await openEditor()
        expect(amountBox()).toHaveValue(null)
        expect(screen.queryByRole('button', { name: 'Clear Chq' })).not.toBeInTheDocument()

        await user.type(amountBox(), '0')
        await user.click(saveButton())
        expect(screen.getByText(/add the date/i)).toBeInTheDocument()
        expect(updateOpeningBalance).not.toHaveBeenCalled()

        fireEvent.change(dateBox(), { target: { value: '2025-01-01' } })
        await user.click(saveButton())
        expect(updateOpeningBalance).toHaveBeenCalledExactlyOnceWith(1, {
          openingBalanceDate: '2025-01-01',
        })
      } finally {
        vi.mocked(useNetWorthCurrent).mockImplementation(() => loadedCurrent() as never)
      }
    })

    it('lists an account that holds several currencies once', async () => {
      const loaded = loadedCurrent()
      loaded.data.breakdown.assets.push({
        ...loaded.data.breakdown.assets[0],
        currency: 'USD',
        openingBalance: null,
        openingBalanceDate: null,
      } as never)
      vi.mocked(useNetWorthCurrent).mockImplementation(() => loaded as never)
      try {
        await openEditor()
        expect(screen.getAllByLabelText('Opening balance for Chq')).toHaveLength(1)
      } finally {
        vi.mocked(useNetWorthCurrent).mockImplementation(() => loadedCurrent() as never)
      }
    })
  })

  it('shows no balance warning when every statement reconciles', () => {
    render(
      <MemoryRouter>
        <NetWorthPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/disagree with the bank/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/no opening-balance date/i)).not.toBeInTheDocument()
  })

  describe('balance integrity', () => {
    afterEach(() => {
      vi.mocked(useBalanceIntegrity).mockImplementation(() => cleanIntegrity())
    })

    it('lists statement balance mismatches with computed, statement and delta, and badges the row', () => {
      renderWithIntegrity({
        statementsChecked: 3,
        statementMismatches: [
          {
            accountId: 7,
            accountName: 'Visa',
            accountType: 'credit_card',
            statementId: 11,
            statementDate: '2026-09-03',
            currency: 'CAD',
            computedBalance: 36354.86,
            statementBalance: 22700,
            delta: 13654.86,
          },
        ],
        undatedOpeningBalances: [],
      })
      const alert = screen.getByRole('alert', { name: /statement balances/i })
      expect(alert).toHaveTextContent(/1 statement balance disagrees with the bank/i)
      // Account, statement date, computed, statement, difference.
      for (const cell of ['Visa', '2026-09-03', /36,354\.86/, /22,700\.00/, /13,654\.86/]) {
        expect(within(alert).getByText(cell)).toBeInTheDocument()
      }
      expect(screen.getByText(/Statement mismatch/)).toBeInTheDocument()
    })

    it('warns about an opening balance with no date and badges the row', () => {
      renderWithIntegrity({
        statementsChecked: 0,
        statementMismatches: [],
        undatedOpeningBalances: [
          { accountId: 7, accountName: 'Visa', openingBalance: -13654.86, currency: 'CAD' },
        ],
      })
      const alert = screen.getByRole('alert', { name: /opening balances/i })
      expect(alert).toHaveTextContent(/1 account has an opening balance with no opening-balance date/i)
      expect(within(alert).getByText(/Visa/)).toBeInTheDocument()
      expect(within(alert).getByText(/13,654\.86/)).toBeInTheDocument()
      expect(screen.getByText(/Opening balance undated/)).toBeInTheDocument()
    })
  })
})
