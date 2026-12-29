import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CarryforwardDto } from '@cashflow/shared'
import { ToastProvider } from '@/components/ui/toast'

void React

const save = vi.fn()
const remove = vi.fn()
let stored: CarryforwardDto[] = []

vi.mock('../../hooks/useCarryforwards', () => ({
  useCarryforwards: () => ({ carryforwards: stored, error: null, save, remove }),
}))

import { OpeningBalances } from './OpeningBalances'

const show = () =>
  render(
    <ToastProvider>
      <OpeningBalances year={2026} />
    </ToastProvider>,
  )

const rrspBox = () => screen.getByLabelText('RRSP deduction limit for 2026') as HTMLInputElement

describe('OpeningBalances', () => {
  beforeEach(() => {
    stored = []
    save.mockReset().mockResolvedValue(undefined)
    remove.mockReset().mockResolvedValue(undefined)
  })

  it('saves only the boxes filled in, for the year before the return', async () => {
    show()
    fireEvent.change(rrspBox(), { target: { value: '20,000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save balances' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith(2025, { rrsp_room: '20,000' }))
    await waitFor(() => expect(rrspBox().value).toBe(''))
  })

  it('names the year each limit applies to when the notice year changes', () => {
    show()
    fireEvent.change(screen.getByLabelText('Notice for tax year'), { target: { value: '2024' } })
    expect(screen.getByLabelText('RRSP deduction limit for 2025')).toBeInTheDocument()
    expect(screen.getByLabelText('FHSA contributions to the end of 2024')).toBeInTheDocument()
  })

  it('says why a save failed and keeps what was typed', async () => {
    save.mockRejectedValue(new Error('"12a" is not an amount.'))
    show()
    fireEvent.change(rrspBox(), { target: { value: '12a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save balances' }))
    expect(await screen.findByText('"12a" is not an amount.')).toBeInTheDocument()
    expect(rrspBox().value).toBe('12a')
  })

  it('lists stored balances and offers to remove only the entered ones', async () => {
    stored = [
      { id: 1, kind: 'rrsp_room', asOfYear: 2024, amount: '20000.0000', source: 'entered' },
      { id: 2, kind: 'rrsp_room', asOfYear: 2025, amount: '24000.0000', source: 'rolled' },
      { id: 3, kind: 'cap_loss', asOfYear: 2023, amount: '0.0000', source: 'rolled' },
    ]
    show()
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows.map((r) => within(r).getAllByRole('cell')[0].textContent)).toEqual(['2025', '2024'])
    expect(within(rows[0]).getByText('calculated')).toBeInTheDocument()
    expect(within(rows[0]).queryByRole('button')).toBeNull()
    fireEvent.click(within(rows[1]).getByRole('button', { name: /entered for 2024/ }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(2024))
  })
})
