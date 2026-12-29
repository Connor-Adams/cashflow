import type { TransactionFilterPayload, TransactionStatus } from '../types/api'

/** Enrichment buckets the settings tab links to, with their chip labels. */
export const ENRICHMENT_FILTER_LABELS = {
  autoSource: 'Source',
  autoConfidence: 'Confidence',
  txnType: 'Type',
  merchantCanonical: 'Merchant',
} as const

export type EnrichmentFilterKey = keyof typeof ENRICHMENT_FILTER_LABELS
export type EnrichmentFilters = Partial<Record<EnrichmentFilterKey, string>>

export const ENRICHMENT_FILTER_KEYS = Object.keys(ENRICHMENT_FILTER_LABELS) as EnrichmentFilterKey[]

/** Every filter the Transactions page can have active. */
export type TransactionFilters = {
  reviewOnly: boolean
  businessOnly: boolean
  currency: string
  category: string
  dateFrom: string
  dateTo: string
  importBatch: string
  ids: string
  status: '' | TransactionStatus
  labels: number[]
  accountId: string
  merchant: string
  enrichment: EnrichmentFilters
}

/**
 * The one translation from page state to the server's filter fields. The list,
 * the CSV export and "Apply to all matching" all send its result, so a filter
 * that narrows the table narrows the other two as well. Add new filters here,
 * never at a call site.
 */
export function buildTransactionFilter(filters: TransactionFilters): TransactionFilterPayload {
  const payload: TransactionFilterPayload = {}
  if (filters.reviewOnly) payload.reviewFlag = true
  if (filters.businessOnly) payload.business = true
  const text = {
    currency: filters.currency.trim(),
    category: filters.category.trim(),
    dateFrom: filters.dateFrom.trim(),
    dateTo: filters.dateTo.trim(),
    importBatch: filters.importBatch.trim(),
    ids: filters.ids.trim(),
    labels: filters.labels.join(','),
    accountId: filters.accountId,
    // Stored names, matched exactly: leave their whitespace alone.
    merchant: filters.merchant,
    ...filters.enrichment,
  }
  for (const [key, value] of Object.entries(text) as Array<[keyof typeof text, string | undefined]>) {
    if (value) payload[key] = value
  }
  if (filters.status) payload.status = filters.status
  return payload
}

/** The same filter as a query string, for the list and export requests. */
export function transactionFilterQuery(
  filter: TransactionFilterPayload,
  paging: Record<string, string> = {},
): string {
  const qs = new URLSearchParams(paging)
  for (const [key, value] of Object.entries(filter)) qs.set(key, String(value))
  return qs.toString()
}
