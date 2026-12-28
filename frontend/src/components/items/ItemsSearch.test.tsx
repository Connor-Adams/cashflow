import React from 'react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { ItemsSearch } from './ItemsSearch'
import { ToastProvider } from '@/components/ui/toast'
import * as api from '@/lib/api'

void React

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, getJson: vi.fn(), getFile: vi.fn() }
})

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>{children}</ToastProvider>
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(api.getJson).mockResolvedValue({ items: [], nextCursor: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ItemsSearch', () => {
  it('debounces input by 300ms', () => {
    const onChangeFilters = vi.fn()
    render(<ItemsSearch filters={{}} onChangeFilters={onChangeFilters} onOpenItem={() => {}} />, { wrapper: Providers })
    const input = screen.getByPlaceholderText(/search items/i)
    fireEvent.change(input, { target: { value: 'usb' } })
    onChangeFilters.mockClear()
    vi.advanceTimersByTime(299)
    expect(onChangeFilters).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2)
    expect(onChangeFilters).toHaveBeenCalledWith(expect.objectContaining({ q: 'usb' }))
  })

  it('export downloads the filtered CSV from the API', async () => {
    vi.useRealTimers()
    vi.mocked(api.getFile).mockResolvedValue(new Blob(['id\r\n1\r\n'], { type: 'text/csv' }))
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    render(<ItemsSearch filters={{ vendor: 'amazon' }} onChangeFilters={() => {}} onOpenItem={() => {}} />, {
      wrapper: Providers,
    })
    fireEvent.click(screen.getByRole('button', { name: /export csv/i }))
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled())
    expect(api.getFile).toHaveBeenCalledWith('/api/items?vendor=amazon&format=csv', 'text/csv')
  })

  it('shows an error when the export fails', async () => {
    vi.useRealTimers()
    vi.mocked(api.getFile).mockRejectedValue(new Error('The server did not return the exported file.'))
    render(<ItemsSearch filters={{}} onChangeFilters={() => {}} onOpenItem={() => {}} />, { wrapper: Providers })
    fireEvent.click(screen.getByRole('button', { name: /export csv/i }))
    expect(await screen.findByText('The server did not return the exported file.')).toBeInTheDocument()
  })
})
