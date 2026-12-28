import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DataTab } from './DataTab'
import { ToastProvider } from '@/components/ui/toast'
import * as api from '@/lib/api'

void React

vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/api')>('@/lib/api')),
  getJson: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

it('links a finished export to the API host, not the web host (#56)', async () => {
  vi.stubGlobal('__CASHFLOW_CONFIG__', { API_BASE: 'https://api.example.test' })
  vi.mocked(api.getJson).mockResolvedValue({
    data: [
      {
        id: 4,
        status: 'ready',
        requestedAt: '2026-12-01T00:00:00.000Z',
        readyAt: '2026-12-01T00:01:00.000Z',
        expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        byteSize: 10,
        errorMessage: null,
        downloadUrl: '/api/me/export/4/download?exp=1&sig=a',
      },
    ],
  })
  render(<DataTab />, { wrapper: ToastProvider })
  expect(await screen.findByTestId('download-link-4')).toHaveAttribute(
    'href',
    'https://api.example.test/api/me/export/4/download?exp=1&sig=a',
  )
})
