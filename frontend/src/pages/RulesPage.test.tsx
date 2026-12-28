import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { RulesPage } from './RulesPage'
import { ToastProvider } from '@/components/ui/toast'
import { resetLabelsCache } from '../lib/useLabels'

const SAMPLE_RULES = [
  { id: 1, merchantPattern: 'amazon', matchKind: 'substring', priority: 0, category: 'Shopping', isBusiness: false, splitType: 'me', pctMe: null, pctPartner: null, usageCount: 1204 },
  { id: 2, merchantPattern: 'uber', matchKind: 'substring', priority: 0, category: 'Transport', isBusiness: false, splitType: 'me', pctMe: null, pctPartner: null, usageCount: 312 },
]

type MockOverrides = {
  /**
   * Override the auto-suggestions endpoint body. Useful for asserting
   * defensive behaviour when the backend returns a malformed payload (e.g.
   * `{}` without a `suggestions` field).
   */
  autoSuggestionsBody?: unknown
}

function mockFetch(rules: typeof SAMPLE_RULES, overrides: MockOverrides = {}) {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo) => {
    const url = String(input)
    if (url.endsWith('/api/rules')) return Promise.resolve({ ok: true, json: () => Promise.resolve(rules) } as Response)
    if (url.endsWith('/api/ai/rule-proposals')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ proposals: [] }) } as Response)
    if (url.endsWith('/api/rules/auto-suggestions')) return Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve(
          overrides.autoSuggestionsBody !== undefined
            ? overrides.autoSuggestionsBody
            : { suggestions: [] },
        ),
    } as Response)
    if (url.endsWith('/api/rules/health')) return Promise.resolve({ ok: true, json: () => Promise.resolve({
      windowDays: 90,
      totalRules: rules.length,
      totalTransactions: 0,
      hitCount: 0,
      hitRate: 0,
      uncategorizedCount: 0,
      reviewFlagCount: 0,
      staleRules: [],
      duplicateRules: [],
      topMerchantsWithoutRules: [],
    }) } as Response)
    if (url.endsWith('/api/rules/preview-pattern')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ matches: 3 }) } as Response)
    if (url.endsWith('/api/rules/suggestions')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ suggestions: [] }) } as Response)
    if (url.endsWith('/api/transactions/category-hints')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ categories: [] }) } as Response)
    if (url.endsWith('/api/labels')) return Promise.resolve({ ok: true, json: () => Promise.resolve([
      { id: 11, name: 'reimbursable', usageCount: 3 },
      { id: 12, name: 'tax-deductible', usageCount: 0 },
    ]) } as Response)
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) } as Response)
  }))
}

describe('RulesPage', () => {
  beforeEach(() => {
    resetLabelsCache()
    mockFetch(SAMPLE_RULES)
    Element.prototype.scrollIntoView = vi.fn()
  })

  describe('?focus query param', () => {
    it('applies isFocused class to the row whose id matches focus', async () => {
      render(
        <MemoryRouter initialEntries={['/rules?focus=2']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
      await waitFor(() => expect(screen.getByText('uber')).toBeInTheDocument())
      const row = screen.getByText('uber').closest('tr')!
      expect(row.className).toContain('isFocused')
    })

    it('calls scrollIntoView on the focused row', async () => {
      render(
        <MemoryRouter initialEntries={['/rules?focus=2']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
      await waitFor(() => expect(screen.getByText('uber')).toBeInTheDocument())
      await waitFor(() =>
        expect(Element.prototype.scrollIntoView).toHaveBeenCalled(),
      )
    })

    it('does not error when focus is missing', async () => {
      render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      const row = screen.getByText('amazon').closest('tr')!
      expect(row.className).not.toContain('isFocused')
    })
  })

  describe('shared split share validation', () => {
    function renderRules() {
      return render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
    }

    it('rejects an out-of-range single share with an inline error', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      await userEvent.selectOptions(screen.getByLabelText(/^split$/i), 'shared')
      await userEvent.type(screen.getByLabelText(/your share/i), '150')
      expect(await screen.findByRole('alert')).toHaveTextContent(/between 0 and 100/i)
      expect(screen.getByRole('button', { name: /add rule/i })).toBeDisabled()
    })

    it('submits a single-sided share as a fraction with the other side omitted', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      await userEvent.type(screen.getByLabelText(/^pattern$/i), 'costco')
      await userEvent.selectOptions(screen.getByLabelText(/^split$/i), 'shared')
      await userEvent.type(screen.getByLabelText(/your share/i), '60')
      await userEvent.click(screen.getByRole('button', { name: /add rule/i }))
      await waitFor(() => {
        const post = vi
          .mocked(fetch)
          .mock.calls.find(
            (c) =>
              String(c[0]).endsWith('/api/rules') &&
              (c[1] as RequestInit | undefined)?.method === 'POST',
          )
        expect(post).toBeTruthy()
        const body = JSON.parse(String((post![1] as RequestInit).body))
        // The backend treats a missing side as the complement (1 - pctMe), so
        // 60 must arrive as the fraction '0.6' with pctPartner null.
        expect(body.pctMe).toBe('0.6')
        expect(body.pctPartner).toBeNull()
      })
    })
  })

  describe('rule actions: set_txn_type', () => {
    function renderRules() {
      return render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
    }

    it('posts a set_txn_type action when a transaction type is chosen', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())

      await userEvent.type(screen.getByLabelText(/^pattern$/i), 'cdg labs')
      await userEvent.selectOptions(screen.getByLabelText(/transaction type/i), 'income')
      await userEvent.click(screen.getByRole('button', { name: /add rule/i }))

      await waitFor(() => {
        const post = vi
          .mocked(fetch)
          .mock.calls.find(
            (c) =>
              String(c[0]).endsWith('/api/rules') &&
              (c[1] as RequestInit | undefined)?.method === 'POST',
          )
        expect(post).toBeTruthy()
        const body = JSON.parse(String((post![1] as RequestInit).body))
        expect(body.actions).toEqual(
          expect.arrayContaining([{ type: 'set_txn_type', payload: { txnType: 'income' } }]),
        )
      })
    })

    it('posts no set_txn_type action when left unset', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())

      await userEvent.type(screen.getByLabelText(/^pattern$/i), 'acme')
      await userEvent.click(screen.getByRole('button', { name: /add rule/i }))

      await waitFor(() => {
        const post = vi
          .mocked(fetch)
          .mock.calls.find(
            (c) =>
              String(c[0]).endsWith('/api/rules') &&
              (c[1] as RequestInit | undefined)?.method === 'POST',
          )
        expect(post).toBeTruthy()
        const body = JSON.parse(String((post![1] as RequestInit).body))
        expect(
          (body.actions as Array<{ type: string }>).some((a) => a.type === 'set_txn_type'),
        ).toBe(false)
      })
    })

    // txn_type decides whether a row is spend at all. Picking one of the
    // destructive values must say so before the rule is saved and backfilled
    // over history.
    it('warns when a destructive transaction type is chosen, and not otherwise', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())

      const select = screen.getByLabelText(/transaction type/i)
      expect(screen.queryByTestId('txn-type-warning')).toBeNull()

      await userEvent.selectOptions(select, 'transfer')
      expect(await screen.findByTestId('txn-type-warning')).toBeInTheDocument()

      await userEvent.selectOptions(select, 'income')
      await waitFor(() => expect(screen.queryByTestId('txn-type-warning')).toBeNull())
    })
  })

  describe('rule actions: tags + alert (issue #795)', () => {
    function renderRules() {
      return render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
    }

    it('adds set_label and set_alert action rows and posts them in actions[]', async () => {
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      // Tags load from /api/labels.
      const tagButton = await screen.findByRole('button', { name: 'reimbursable' })

      await userEvent.type(screen.getByLabelText(/^pattern$/i), 'acme')
      await userEvent.click(tagButton)
      // Enable the alert and set severity + title.
      await userEvent.click(screen.getByLabelText(/raise alert/i))
      await userEvent.selectOptions(screen.getByLabelText(/severity/i), 'warn')
      await userEvent.type(screen.getByLabelText(/title/i), 'ACME charge')

      await userEvent.click(screen.getByRole('button', { name: /add rule/i }))

      await waitFor(() => {
        const post = vi
          .mocked(fetch)
          .mock.calls.find(
            (c) =>
              String(c[0]).endsWith('/api/rules') &&
              (c[1] as RequestInit | undefined)?.method === 'POST',
          )
        expect(post).toBeTruthy()
        const body = JSON.parse(String((post![1] as RequestInit).body))
        expect(body.actions).toEqual(
          expect.arrayContaining([
            { type: 'set_label', payload: { labelId: 11 } },
            { type: 'set_alert', payload: { severity: 'warn', title: 'ACME charge' } },
          ]),
        )
      })
    })
  })

  describe('auto-suggestions resilience', () => {
    it('renders rules when /api/rules/auto-suggestions returns body without a suggestions field', async () => {
      // Regression: prior implementation read `r.suggestions` unconditionally
      // and then called `.length` on it, crashing the page when the backend
      // (or a test stub) returned `{}` instead of `{ suggestions: [] }`.
      mockFetch(SAMPLE_RULES, { autoSuggestionsBody: {} })
      render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      // Sanity: the auto-suggestions section header should not appear when
      // there are no suggestions to surface.
      expect(screen.queryByText(/Auto-rule suggestions/i)).toBeNull()
    })
  })
  describe('preview debounce lifecycle', () => {
    function renderRules() {
      return render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
    }

    function previewCalls() {
      return vi
        .mocked(fetch)
        .mock.calls.filter((c) => String(c[0]).includes('/api/rules/preview-pattern'))
    }

    it('clears the pending preview debounce when the page unmounts', async () => {
      // Regression: the 300ms debounce timer was never cleared on unmount, so
      // it fired after the test environment was torn down and React touched a
      // `window` that no longer existed — an unhandled rejection that reds the
      // whole vitest run without failing a single test.
      const { unmount } = renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())

      vi.useFakeTimers()
      try {
        fireEvent.change(screen.getByLabelText(/^pattern$/i), {
          target: { value: 'costco' },
        })
        unmount()
        vi.advanceTimersByTime(5000)
      } finally {
        vi.useRealTimers()
      }

      expect(previewCalls()).toHaveLength(0)
    })

  })

  describe('category paths and export', () => {
    function renderRules() {
      render(
        <MemoryRouter initialEntries={['/rules']}>
          <ToastProvider>
            <RulesPage />
          </ToastProvider>
        </MemoryRouter>,
      )
    }

    /** Answer `path` with `response`; everything else keeps its default mock. */
    function respondTo(path: string, response: () => Response) {
      const fallback = vi.mocked(fetch).getMockImplementation()!
      vi.mocked(fetch).mockImplementation((input, init) =>
        String(input).endsWith(path) ? Promise.resolve(response()) : fallback(input, init),
      )
    }

    it('creates a rule with the leaf name of the picked category (#52)', async () => {
      respondTo('/api/categories/resolve-path', () =>
        Response.json({ id: 12, name: 'Groceries', path: 'Food / Groceries', createdIds: [] }),
      )
      renderRules()
      await waitFor(() => expect(screen.getByText('amazon')).toBeInTheDocument())
      fireEvent.change(screen.getByLabelText(/^pattern$/i), { target: { value: 'superstore' } })
      fireEvent.change(screen.getByPlaceholderText('Groceries'), { target: { value: 'Food / Groceries' } })
      await userEvent.click(screen.getByRole('button', { name: 'Add rule' }))
      const created = await waitFor(() => {
        const call = vi
          .mocked(fetch)
          .mock.calls.find(([url, init]) => String(url).endsWith('/api/rules') && init?.method === 'POST')
        expect(call).toBeDefined()
        return JSON.parse(String(call![1]!.body))
      })
      expect(created.category).toBe('Groceries')
      expect(created.actions).toContainEqual({ type: 'set_category', payload: { category: 'Groceries' } })
    })

    it('does not save a web page as the rules export (#56)', async () => {
      URL.createObjectURL = vi.fn(() => 'blob:x')
      respondTo('/api/rules/export', () =>
        new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }),
      )
      renderRules()
      await userEvent.click(await screen.findByRole('button', { name: 'Export rules' }))
      expect(await screen.findByText('The server did not return the exported file.')).toBeInTheDocument()
      expect(URL.createObjectURL).not.toHaveBeenCalled()
    })
  })
})
