import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ToastProvider } from '@/components/ui/toast'
import { LargePurchasesPage } from './LargePurchasesPage'
import { getJson } from '../lib/api'
import type { LargePurchaseReviewStatus } from '../types/largePurchaseReview'

vi.mock('../lib/api', () => ({
  getJson: vi.fn(),
  patchJson: vi.fn(() => Promise.resolve({})),
}))

function row(id: number, merchant: string, status: LargePurchaseReviewStatus) {
  return {
    id,
    date: '2026-05-10',
    merchant,
    amount: '-900.0000',
    currency: 'CAD',
    finalCategory: 'Electronics',
    accountName: 'Visa',
    review: {
      transactionId: id,
      status,
      categoryConfirmed: null,
      businessRelevant: null,
      receiptConfirmed: null,
      warrantyTracked: null,
      reimbursementTracked: null,
      notes: null,
      reviewedAt: null,
    },
  }
}

function mockResponse(rows: ReturnType<typeof row>[], total = rows.length) {
  vi.mocked(getJson).mockResolvedValue({
    data: rows,
    count: rows.length,
    total,
    threshold: '500.0000',
  })
}

function renderPage() {
  render(
    <MemoryRouter>
      <ToastProvider>
        <LargePurchasesPage />
      </ToastProvider>
    </MemoryRouter>,
  )
}

describe('LargePurchasesPage', () => {
  beforeEach(() => {
    vi.mocked(getJson).mockReset()
  })

  it('asks the server for one review state per tab instead of filtering a capped list', async () => {
    mockResponse([row(1, 'New TV', 'pending')])
    renderPage()
    expect(await screen.findByText('New TV')).toBeInTheDocument()
    expect(getJson).toHaveBeenLastCalledWith('/api/large-purchases/inbox')

    mockResponse([row(2, 'Old couch', 'dismissed')])
    fireEvent.click(screen.getByRole('tab', { name: 'Dismissed' }))
    expect(await screen.findByText('Old couch')).toBeInTheDocument()
    expect(getJson).toHaveBeenLastCalledWith('/api/large-purchases/all?status=dismissed')

    fireEvent.click(screen.getByRole('tab', { name: 'Reviewed' }))
    await waitFor(() =>
      expect(getJson).toHaveBeenLastCalledWith('/api/large-purchases/all?status=reviewed'),
    )
  })

  it('says so when more purchases match than the page shows', async () => {
    mockResponse([row(1, 'New TV', 'pending')], 240)
    renderPage()
    expect(await screen.findByText('Showing the 1 largest of 240.')).toBeInTheDocument()
  })

  it('shows no cap notice when everything fits', async () => {
    mockResponse([row(1, 'New TV', 'pending')])
    renderPage()
    expect(await screen.findByText('New TV')).toBeInTheDocument()
    expect(screen.queryByText(/largest of/)).not.toBeInTheDocument()
  })
})
