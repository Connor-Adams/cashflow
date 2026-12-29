import React from 'react'
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { TransactionsPage } from './TransactionsPage'
import { ToastProvider } from '@/components/ui/toast'
import * as api from '@/lib/api'
import type { Transaction } from '@/types/api'

void React

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    getJson: vi.fn(),
    patchJson: vi.fn(),
    postJson: vi.fn(),
    deleteReq: vi.fn(),
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  vi.mocked(api.getJson).mockImplementation(async (path: string) => {
    if (path.startsWith('/api/transactions?')) {
      return { data: [], page: 1, pageSize: 25, total: 0 }
    }
    if (path === '/api/transactions/category-hints') return { categories: [] }
    if (path === '/api/ai/status') return { openai: false }
    if (path === '/api/contacts') return []
    if (path === '/api/categories/tree') return []
    return null
  })
})

function renderPage() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <TransactionsPage />
      </ToastProvider>
    </MemoryRouter>,
  )
}

describe('TransactionsPage date range validation', () => {
  it('shows inline error when dateFrom > dateTo', async () => {
    renderPage()
    const fromInput = await screen.findByLabelText(/^from$/i)
    const toInput = await screen.findByLabelText(/^to$/i)
    await userEvent.type(fromInput, '2026-05-10')
    await userEvent.type(toInput, '2026-05-01')
    await waitFor(() =>
      expect(
        screen.getByText(/end date must be on or after start date/i),
      ).toBeInTheDocument(),
    )
  })

  it('allows dateFrom === dateTo (one-day filter)', async () => {
    renderPage()
    const fromInput = await screen.findByLabelText(/^from$/i)
    const toInput = await screen.findByLabelText(/^to$/i)
    await userEvent.type(fromInput, '2026-05-10')
    await userEvent.type(toInput, '2026-05-10')
    expect(
      screen.queryByText(/end date must be on or after start date/i),
    ).not.toBeInTheDocument()
  })

  it('does not fire a transactions list request with an invalid range', async () => {
    renderPage()
    // Initial mount triggers one /api/transactions GET.
    await waitFor(() =>
      expect(
        vi
          .mocked(api.getJson)
          .mock.calls.filter((c) =>
            String(c[0]).startsWith('/api/transactions?'),
          ).length,
      ).toBeGreaterThanOrEqual(1),
    )
    const initialCount = vi
      .mocked(api.getJson)
      .mock.calls.filter((c) => String(c[0]).startsWith('/api/transactions?'))
      .length
    const fromInput = await screen.findByLabelText(/^from$/i)
    const toInput = await screen.findByLabelText(/^to$/i)
    await userEvent.type(fromInput, '2026-05-10')
    await userEvent.type(toInput, '2026-05-01')
    // wait for the error to be present
    await screen.findByText(/end date must be on or after start date/i)
    // Now any subsequent /api/transactions GETs (since the bad range was
    // entered) should not include the dateFrom or dateTo query params.
    const afterCalls = vi
      .mocked(api.getJson)
      .mock.calls.filter((c) => String(c[0]).startsWith('/api/transactions?'))
      .slice(initialCount)
    // Confirm no API call was issued with the invalid (dateFrom > dateTo) pair.
    for (const call of afterCalls) {
      const url = String(call[0])
      const u = new URL(url, 'http://localhost')
      const from = u.searchParams.get('dateFrom')
      const to = u.searchParams.get('dateTo')
      if (from && to) {
        expect(from <= to).toBe(true)
      }
    }
  })
})

describe('TransactionsPage transaction status controls', () => {
  it('sends status query param from the status filter chips', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /^pending$/i }))
    await waitFor(() =>
      expect(
        vi
          .mocked(api.getJson)
          .mock.calls.some((call) => String(call[0]).includes('status=pending')),
      ).toBe(true),
    )
  })

  it('renders Pending and Cleared badges but no Posted badge', async () => {
    vi.mocked(api.getJson).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/transactions?')) {
        return {
          data: [
            makeTransaction({ id: 1, merchantClean: 'Pending Merchant', status: 'pending' }),
            makeTransaction({ id: 2, merchantClean: 'Cleared Merchant', status: 'cleared' }),
            makeTransaction({ id: 3, merchantClean: 'Posted Merchant', status: 'posted' }),
          ],
          page: 1,
          pageSize: 25,
          total: 3,
        }
      }
      if (path === '/api/transactions/category-hints') return { categories: [] }
      if (path === '/api/ai/status') return { openai: false }
      if (path === '/api/contacts') return []
      if (path === '/api/categories/tree') return []
      return null
    })
    renderPage()
    expect(await screen.findByText('Pending')).toBeInTheDocument()
    expect(screen.getAllByText('Cleared').length).toBeGreaterThan(0)
    expect(screen.queryByTitle('Posted')).not.toBeInTheDocument()
  })

  it('confirms before changing a transaction to cleared', async () => {
    vi.mocked(api.getJson).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/transactions?')) {
        return {
          data: [makeTransaction({ id: 11, merchantClean: 'Clear Me', status: 'posted' })],
          page: 1,
          pageSize: 25,
          total: 1,
        }
      }
      if (path === '/api/transactions/category-hints') return { categories: [] }
      if (path === '/api/ai/status') return { openai: false }
      if (path === '/api/contacts') return []
      if (path === '/api/categories/tree') return []
      return null
    })
    renderPage()
    const statusSelect = await screen.findByLabelText(/status for clear me/i)
    await userEvent.selectOptions(statusSelect, 'cleared')
    expect(await screen.findByText('Mark as cleared?')).toBeInTheDocument()
    expect(
      screen.getByText('Cleared usually comes from statement reconciliation. Continue?'),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Mark cleared' }))
    await waitFor(() =>
      expect(api.patchJson).toHaveBeenCalledWith('/api/transactions/11', {
        status: 'cleared',
      }),
    )
  })
})

describe('TransactionsPage tax treatment override control', () => {
  it('changing tax treatment override includes it in the PATCH call', async () => {
    vi.mocked(api.getJson).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/transactions?')) {
        return {
          data: [
            makeTransaction({
              id: 42,
              merchantClean: 'Tax Test Merchant',
              status: 'posted',
              taxTreatmentOverride: null,
            }),
          ],
          page: 1,
          pageSize: 25,
          total: 1,
        }
      }
      if (path === '/api/transactions/category-hints') return { categories: [] }
      if (path === '/api/ai/status') return { openai: false }
      if (path === '/api/contacts') return []
      if (path === '/api/categories/tree') return []
      return null
    })
    vi.mocked(api.patchJson).mockResolvedValue({})
    renderPage()

    const select = await screen.findByRole('combobox', {
      name: /tax treatment override for transaction 42/i,
    })
    await userEvent.selectOptions(select, 'rrsp_contribution')

    const saveButton = screen.getByRole('button', { name: /^save$/i })
    await userEvent.click(saveButton)

    await waitFor(() => {
      expect(api.patchJson).toHaveBeenCalledWith(
        '/api/transactions/42',
        expect.objectContaining({ taxTreatmentOverride: 'rrsp_contribution' }),
      )
    })
  })
})

describe('TransactionsPage share override percent units', () => {
  function mockOneTransaction(overrides: Partial<Transaction> = {}) {
    vi.mocked(api.getJson).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/transactions?')) {
        return {
          data: [
            makeTransaction({
              id: 7,
              merchantClean: 'Split Merchant',
              status: 'posted',
              ...overrides,
            }),
          ],
          page: 1,
          pageSize: 25,
          total: 1,
        }
      }
      if (path === '/api/transactions/category-hints') return { categories: [] }
      if (path === '/api/ai/status') return { openai: false }
      if (path === '/api/contacts') return []
      if (path === '/api/categories/tree') return []
      return null
    })
  }

  it('displays a stored fraction override as a percentage in the row editor', async () => {
    mockOneTransaction({ pctMeOverride: 0.25, pctPartnerOverride: 0.75 })
    renderPage()
    const meInput = await screen.findByLabelText(/my share override for transaction 7/i)
    const ptnInput = screen.getByLabelText(/partner share override for transaction 7/i)
    expect(meInput).toHaveValue('25')
    expect(ptnInput).toHaveValue('75')
  })

  it('sends a 0-1 fraction when a percentage is typed in the row editor', async () => {
    mockOneTransaction()
    vi.mocked(api.patchJson).mockResolvedValue({})
    renderPage()
    const meInput = await screen.findByLabelText(/my share override for transaction 7/i)
    await userEvent.type(meInput, '50')
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() =>
      expect(api.patchJson).toHaveBeenCalledWith(
        '/api/transactions/7',
        expect.objectContaining({ pctMeOverride: 0.5 }),
      ),
    )
  })

  it('does not save an out-of-range row percentage', async () => {
    mockOneTransaction()
    renderPage()
    const meInput = await screen.findByLabelText(/my share override for transaction 7/i)
    await userEvent.type(meInput, '150')
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }))
    expect(api.patchJson).not.toHaveBeenCalled()
  })

  it('converts the bulk % me input from percent to fraction', async () => {
    mockOneTransaction()
    vi.mocked(api.postJson).mockResolvedValue({ updated: 1 })
    renderPage()
    await userEvent.click(await screen.findByLabelText(/select transaction 7/i))
    await userEvent.type(screen.getByLabelText('% me'), '50')
    await userEvent.click(screen.getByRole('button', { name: /apply to selected/i }))
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith(
        '/api/transactions/bulk-patch',
        expect.objectContaining({
          patch: expect.objectContaining({ pctMeOverride: 0.5 }),
        }),
      ),
    )
  })

  it('disables bulk apply for an out-of-range percentage', async () => {
    mockOneTransaction()
    renderPage()
    await userEvent.click(await screen.findByLabelText(/select transaction 7/i))
    await userEvent.type(screen.getByLabelText('% me'), '150')
    expect(screen.getByRole('button', { name: /apply to selected/i })).toBeDisabled()
  })
})

describe('TransactionsPage enrichment deep-link filters', () => {
  it('sends enrichment filter from the URL and shows a clearable chip', async () => {
    render(
      <MemoryRouter initialEntries={['/transactions?autoConfidence=low']}>
        <ToastProvider>
          <TransactionsPage />
        </ToastProvider>
      </MemoryRouter>,
    )
    // Wait for the list request that carries autoConfidence=low
    await waitFor(() => {
      const calls = vi
        .mocked(api.getJson)
        .mock.calls.filter((c) => String(c[0]).startsWith('/api/transactions?'))
      expect(
        calls.some((call) => {
          const url = new URL(String(call[0]), 'http://x')
          return url.searchParams.get('autoConfidence') === 'low'
        }),
      ).toBe(true)
    })
    // A chip labelled "Confidence: low" should be visible
    expect(screen.getByText(/confidence:\s*low/i)).toBeInTheDocument()

    // Clicking the chip removes it, like every other filter chip
    await userEvent.click(screen.getByRole('button', { name: /confidence:\s*low/i }))
    await waitFor(() =>
      expect(screen.queryByText(/confidence:\s*low/i)).not.toBeInTheDocument(),
    )
  })
})

describe('TransactionsPage empty state (#799)', () => {
  it('shows the "No transactions yet" EmptyState with an Import CTA when there is no data', async () => {
    renderPage()
    expect(
      await screen.findByText('No transactions yet'),
    ).toBeInTheDocument()
    const cta = screen.getByRole('link', { name: /import a statement/i })
    expect(cta).toHaveAttribute('href', '/import')
  })
})

type PageMock = { rows?: Transaction[]; total?: number }

/** Serve `rows` from the list endpoint and record every list query. */
function mockList({ rows = [], total = rows.length }: PageMock = {}) {
  vi.mocked(api.getJson).mockImplementation(async (path: string) => {
    if (path.startsWith('/api/transactions?')) return { data: rows, page: 1, pageSize: 25, total }
    if (path === '/api/transactions/category-hints') return { categories: [] }
    if (path === '/api/ai/status') return { openai: false }
    if (path === '/api/contacts') return []
    if (path === '/api/categories/tree') return []
    if (path === '/api/labels') return { labels: [{ id: 4, name: 'Trip', color: null }] }
    return null
  })
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ToastProvider>
        <TransactionsPage />
      </ToastProvider>
    </MemoryRouter>,
  )
}

function lastListQuery(): Record<string, string> {
  const paths = vi
    .mocked(api.getJson)
    .mock.calls.map((c) => String(c[0]))
    .filter((p) => p.startsWith('/api/transactions?'))
  const params = new URL(paths[paths.length - 1], 'http://x').searchParams
  params.delete('page')
  params.delete('pageSize')
  return Object.fromEntries(params)
}

const LINK = '/transactions?ids=5,6,7&txnType=refund&dateFrom=2026-12-01&dateTo=2026-12-31'
const LINK_FILTER = { ids: '5,6,7', txnType: 'refund', dateFrom: '2026-12-01', dateTo: '2026-12-31' }

async function applyToAll(total: number) {
  await userEvent.click(screen.getByLabelText(/mark reviewed/i))
  await userEvent.click(await screen.findByRole('button', { name: `Apply to all ${total} matching` }))
  await userEvent.click(await screen.findByRole('button', { name: `Apply to ${total}` }))
}

describe('TransactionsPage "Apply to all matching" (#49)', () => {
  const rows = [5, 6, 7].map((id) => makeTransaction({ id, merchantClean: `M${id}`, status: 'posted' }))

  it('sends exactly the filter behind the listed rows, and the confirmed count', async () => {
    mockList({ rows })
    vi.mocked(api.postJson).mockResolvedValue({ updated: 3, ids: [5, 6, 7] })
    renderAt(LINK)
    await screen.findByText('M5')
    await waitFor(() => expect(lastListQuery()).toEqual(LINK_FILTER))
    await applyToAll(3)
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith('/api/transactions/bulk-patch-filter', {
        filter: LINK_FILTER,
        expectedCount: 3,
        patch: { reviewFlag: false },
      }),
    )
  })

  it('includes the label filter', async () => {
    sessionStorage.setItem('transactions.labelsFilter', '[4]')
    mockList({ rows })
    vi.mocked(api.postJson).mockResolvedValue({ updated: 3, ids: [5, 6, 7] })
    renderPage()
    await screen.findByText('M5')
    expect(lastListQuery()).toEqual({ currency: 'CAD', labels: '4' })
    await applyToAll(3)
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith(
        '/api/transactions/bulk-patch-filter',
        expect.objectContaining({ filter: { currency: 'CAD', labels: '4' } }),
      ),
    )
  })

  it('shows why the server refused and reloads the list when the count is stale', async () => {
    mockList({ rows })
    vi.mocked(api.postJson).mockRejectedValue(
      new api.ApiError('This filter now matches 4 transactions, not the 3 you confirmed.', 409, '/x', null),
    )
    renderPage()
    await screen.findByText('M5')
    await applyToAll(3)
    expect(await screen.findByText(/now matches 4 transactions/)).toBeInTheDocument()
    const listCalls = () =>
      vi.mocked(api.getJson).mock.calls.filter((c) => String(c[0]).startsWith('/api/transactions?')).length
    await waitFor(() => expect(listCalls()).toBe(2))
  })

  it('cannot be clicked while a changed filter is still loading', async () => {
    mockList({ rows })
    renderPage()
    await screen.findByText('M5')
    await userEvent.click(screen.getByLabelText(/mark reviewed/i))
    vi.mocked(api.getJson).mockImplementation(() => new Promise(() => {}))
    await userEvent.click(screen.getByRole('button', { name: /^pending$/i }))
    expect(screen.getByRole('button', { name: 'Apply to all 3 matching' })).toBeDisabled()
  })

  it('drops rows from the selection once they leave the list', async () => {
    mockList({ rows })
    vi.mocked(api.patchJson).mockResolvedValue({})
    vi.mocked(api.postJson).mockResolvedValue({ updated: 1 })
    renderPage()
    await userEvent.click(await screen.findByLabelText('Select transaction 5'))
    await userEvent.click(screen.getByLabelText('Select transaction 6'))
    mockList({ rows: rows.slice(1) })
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.queryByText('M5')).not.toBeInTheDocument())
    await userEvent.click(screen.getByLabelText(/mark reviewed/i))
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith('/api/transactions/bulk-patch', {
        ids: [6],
        patch: { reviewFlag: false },
      }),
    )
  })
})

describe('TransactionsPage bulk category (#52)', () => {
  it('tags by id instead of sending the picker path', async () => {
    mockList({ rows: [makeTransaction({ id: 7, merchantClean: 'M7', status: 'posted' })] })
    vi.mocked(api.postJson).mockImplementation(async (path: string) =>
      path === '/api/categories/resolve-path'
        ? { id: 12, name: 'Groceries', path: 'Food / Groceries', createdIds: [] }
        : { updated: 1, ids: [7] },
    )
    renderPage()
    await userEvent.click(await screen.findByLabelText('Select transaction 7'))
    const pick = () =>
      fireEvent.change(screen.getByPlaceholderText('override'), { target: { value: 'Food / Groceries' } })
    pick()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to selected' }))
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith('/api/transactions/bulk-patch', {
        ids: [7],
        patch: { categoryOverrideId: 12 },
      }),
    )
    await waitFor(() => expect(screen.getByPlaceholderText('override')).toHaveValue(''))
    pick()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to all 1 matching' }))
    expect(await screen.findByText(/category=Food \/ Groceries/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Apply to 1' }))
    await waitFor(() =>
      expect(api.postJson).toHaveBeenCalledWith(
        '/api/transactions/bulk-patch-filter',
        expect.objectContaining({ patch: { categoryOverrideId: 12 } }),
      ),
    )
  })
})

describe('TransactionsPage export (#56)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubExport(body: string, contentType: string) {
    vi.stubGlobal('__CASHFLOW_CONFIG__', { API_BASE: 'https://api.example.test' })
    const fetchMock = vi.fn(
      async () => new Response(body, { status: 200, headers: { 'Content-Type': contentType } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    return fetchMock
  }

  it('asks the API host for the same filter as the list', async () => {
    mockList({ rows: [makeTransaction({ id: 5, merchantClean: 'M5', status: 'posted' })] })
    const fetchMock = stubExport('id,date\r\n5,2026-12-01\r\n', 'text/csv; charset=utf-8')
    renderAt(LINK)
    await screen.findByText('M5')
    await userEvent.click(screen.getByRole('button', { name: /export transactions as csv/i }))
    expect(await screen.findByText('Exported 1 row.')).toBeInTheDocument()
    const url = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]))
    expect(url.origin + url.pathname).toBe('https://api.example.test/api/transactions/export')
    expect(Object.fromEntries(url.searchParams)).toEqual(LINK_FILTER)
  })

  it('reports a failure when the response is a web page instead of a CSV', async () => {
    mockList()
    stubExport('<!doctype html>\n<html></html>', 'text/html')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /export transactions as csv/i }))
    expect(await screen.findByText("Couldn't export. Try again.")).toBeInTheDocument()
    expect(screen.queryByText(/^Exported/)).not.toBeInTheDocument()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
})

describe('TransactionsPage links from other pages (#58)', () => {
  const costco = makeTransaction({
    id: 5,
    merchantClean: 'Costco',
    status: 'posted',
    accountId: 4,
    account: { id: 4, name: 'Joint Visa', shortCode: null },
  } as Partial<Transaction> & Pick<Transaction, 'id' | 'merchantClean' | 'status'>)

  it.each([
    ['merchant=Costco', { merchant: 'Costco' }, 'Merchant: Costco'],
    ['business=true', { business: 'true' }, 'Business only'],
    ['accountId=4', { accountId: '4' }, 'Account: Joint Visa'],
    ['category=%28uncategorized%29', { category: '(uncategorized)' }, 'Category: (uncategorized)'],
  ])('%s filters the list and shows a chip that removes it', async (query, filter, chipLabel) => {
    mockList({ rows: [costco] })
    renderAt(`/transactions?${query}&currency=CAD`)
    await waitFor(() => expect(lastListQuery()).toEqual({ ...filter, currency: 'CAD' }))
    const chips = await screen.findByLabelText('Active filters')
    await userEvent.click(await within(chips).findByRole('button', { name: new RegExp(escapeRegExp(chipLabel)) }))
    await waitFor(() => expect(lastListQuery()).toEqual({ currency: 'CAD' }))
    expect(screen.queryByText(chipLabel)).not.toBeInTheDocument()
  })

  it('a link is not narrowed by filters left over from earlier in the session', async () => {
    sessionStorage.setItem('transactions.currency', '"CAD"')
    sessionStorage.setItem('transactions.reviewOnly', 'true')
    sessionStorage.setItem('transactions.category', '"Travel"')
    mockList({ rows: [makeTransaction({ id: 9, merchantClean: 'US shop', currency: 'USD', status: 'posted' })] })
    renderAt('/transactions?ids=9')
    await waitFor(() => expect(lastListQuery()).toEqual({ ids: '9' }))
    expect(await screen.findByRole('button', { name: /all currencies/i })).toBeInTheDocument()
  })

  it('Clear filters removes every filter, enrichment included', async () => {
    mockList({ rows: [costco] })
    renderAt('/transactions?merchant=Costco&accountId=4&autoSource=rule&ids=5')
    await waitFor(() => expect(lastListQuery()).toMatchObject({ autoSource: 'rule' }))
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(lastListQuery()).toEqual({ currency: 'CAD' }))
  })
})

describe('TransactionsPage row editing', () => {
  const rows = [
    makeTransaction({ id: 1, merchantClean: 'First', status: 'posted' }),
    makeTransaction({ id: 2, merchantClean: 'Second', status: 'posted' }),
  ]

  it('keeps unsaved edits in other rows when one row is saved', async () => {
    let list = rows
    mockList({ rows })
    const base = vi.mocked(api.getJson).getMockImplementation()!
    // Like the server: every load returns fresh objects.
    vi.mocked(api.getJson).mockImplementation(async (path: string) =>
      path.startsWith('/api/transactions?')
        ? { data: list.map((r) => ({ ...r })), page: 1, pageSize: 25, total: 2 }
        : base(path),
    )
    vi.mocked(api.patchJson).mockImplementation(async () => {
      list = [{ ...rows[0], pctMeOverride: 0.4 }, rows[1]]
      return {}
    })
    renderPage()
    await userEvent.type(await screen.findByLabelText(/my share override for transaction 1/i), '40.0')
    await userEvent.type(screen.getByLabelText(/my share override for transaction 2/i), '70')
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
    await waitFor(() =>
      expect(screen.getByLabelText(/my share override for transaction 1/i)).toHaveValue('40'),
    )
    expect(screen.getByLabelText(/my share override for transaction 2/i)).toHaveValue('70')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })

  it('shows an error and keeps the edit when saving a row fails', async () => {
    mockList({ rows: [rows[0]] })
    vi.mocked(api.patchJson).mockRejectedValue(new Error('Database is down'))
    renderPage()
    await userEvent.type(await screen.findByLabelText(/my share override for transaction 1/i), '40')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Database is down')).toBeInTheDocument()
    expect(screen.getByLabelText(/my share override for transaction 1/i)).toHaveValue('40')
  })

  it('shows an error when clearing a multiway split fails', async () => {
    mockList({ rows: [makeTransaction({ id: 1, merchantClean: 'First', status: 'posted', splitOverride: 'multiway' })] })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"Split is locked"}', { status: 409 })))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Clear split' }))
    expect(await screen.findByText('Split is locked')).toBeInTheDocument()
    vi.unstubAllGlobals()
  })
})

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function makeTransaction(
  overrides: Partial<Transaction> & Pick<Transaction, 'id' | 'merchantClean' | 'status'>,
): Transaction {
  return {
    id: overrides.id,
    accountId: 1,
    householdId: 1,
    createdByUserId: 1,
    visibility: 'shared',
    ownershipType: 'me',
    ownershipContactId: null,
    importBatch: 'test',
    date: '2026-05-01',
    merchantRaw: overrides.merchantClean,
    merchantClean: overrides.merchantClean,
    amount: -10,
    currency: 'CAD',
    notes: null,
    sourceReference: null,
    sourceRowFingerprint: `row-${overrides.id}`,
    appliedRuleId: null,
    autoCategory: null,
    categoryOverride: null,
    finalCategory: null,
    categoryOverrideId: null,
    finalCategoryId: null,
    autoBusiness: null,
    businessOverride: null,
    finalBusiness: false,
    taxTreatmentOverride: null,
    autoSplitType: null,
    splitOverride: null,
    finalSplitType: 'me',
    autoPctMe: null,
    pctMeOverride: null,
    finalPctMe: null,
    autoPctPartner: null,
    pctPartnerOverride: null,
    finalPctPartner: null,
    myShareAmount: -10,
    partnerShareAmount: 0,
    businessAmount: 0,
    reviewFlag: false,
    reviewedAt: null,
    merchantCanonical: null,
    txnType: 'purchase',
    autoSource: null,
    autoConfidence: null,
    linkedTransactionId: null,
    transferPurpose: null,
    transferLinkedAt: null,
    isRecurring: false,
    status: overrides.status,
    ...overrides,
  }
}
