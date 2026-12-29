import { useCallback, useEffect, useMemo, useRef, useState, } from 'react'
import type { ChangeEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Alert } from '@connor-adams/designsystem'
import { EmptyState } from '@connor-adams/designsystem'
import { Badge } from '@connor-adams/designsystem'
import { Button } from '@connor-adams/designsystem'
import { Card } from '@connor-adams/designsystem'
import { useConfirm } from '@/lib/ds-extras'
import { Input } from '@connor-adams/designsystem'
import { Label } from '@connor-adams/designsystem'
import { NativeSelect } from '@connor-adams/designsystem'
import { PageHeader } from '@/components/ui/page-header'
import { SkeletonRow } from '@/lib/ds-extras'
import { SectionHeader } from '@/components/ui/section-header'
import { Grid } from '@/lib/ds-extras'
import { StatCard } from '@connor-adams/designsystem'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@connor-adams/designsystem'
import { useToast } from '@/components/ui/toast'
import { CategoryCloudPicker } from '../components/CategoryCloudPicker'
import { CategoryIcon } from '../components/CategoryIcon'
import { LabelChipPicker } from '../components/transactions/LabelChipPicker'
import { labelChipStyle } from '../lib/labelColors'
import { SavedFiltersDropdown } from '../components/transactions/SavedFiltersDropdown'
import type { SavedFilter } from '../components/transactions/SavedFiltersDropdown'
import { EnrichmentSignalsDialog } from '../components/EnrichmentSignalsDialog'
import { TransactionRevisionsDialog } from '../components/TransactionRevisionsDialog'
import ReceiptItemsDrawer from '../components/ReceiptItemsDrawer'
import { TxnMerchantCell, TxnMerchantName, TxnMerchantMeta } from '@/components/ui/txn-merchant-cell'
import { CounterpartyCell } from '../components/CounterpartyCell'
import { RefundBadge } from '../components/RefundBadge'
import type { ReceiptWithItems } from '../../../shared/api-types'
import {
  ApiError,
  getFile,
  getJson,
  patchJson,
  postJson,
  splitTransaction,
  unsplitTransaction,
} from '../lib/api'
import {
  fromDateInputValue,
  getRelativeDateRange,
  toDateInputValue,
  todayDateInputValue,
} from '../lib/dateInput'
import { downloadBlob } from '../lib/csv'
import { formatMoney } from '../lib/formatMoney'
import type {
  BulkPatchFilterRequest,
  BulkPatchFilterResponse,
  Contact,
  Paginated,
  Transaction,
  TransactionStatus,
  TransactionBulkPatch,
  TransactionFilterPayload,
  TransactionLabelRef,
} from '../types/api'
import { useLabels } from '../lib/useLabels'
import { useSessionState } from '../lib/useSessionState'
import { notifyReceiptsChanged } from '@/hooks/useReceiptCompleteness'
import { useAttachAndAnalyzeReceipt } from '../lib/useAttachAndAnalyzeReceipt'
import { TAX_TREATMENTS } from '../lib/taxTreatment'
import { TaxTreatmentSelect } from '../components/TaxTreatmentSelect'
import type { TaxTreatment } from '../lib/taxTreatment'
import { MultiwaySplitEditor } from '../components/MultiwaySplitEditor'
import { useCategoryPaths } from '../lib/useCategoryPaths'
import { useCategoryTree } from '../lib/useCategoryTree'
import { buildPathById } from '../lib/categoryPathById'
import { resolveCategoryPatch, categoryFieldChanged } from './transactionsCategory'
import {
  buildTransactionFilter,
  ENRICHMENT_FILTER_KEYS,
  ENRICHMENT_FILTER_LABELS,
  transactionFilterQuery,
} from './transactionsFilter'
import type { EnrichmentFilters, TransactionFilters } from './transactionsFilter'

/** URL params another page may link here with. */
const LINK_PARAMS = [
  'category',
  'currency',
  'dateFrom',
  'dateTo',
  'importBatch',
  'reviewFlag',
  'business',
  'ids',
  'status',
  'accountId',
  'merchant',
  ...ENRICHMENT_FILTER_KEYS,
]

/** A page of rows, with the filter it was loaded with. */
type LoadedPage = Paginated<Transaction> & { filter: TransactionFilterPayload }

type CategoryHint = {
  label: string
  usageCount: number
}

type AiSuggestion = {
  category: string | null
  business: boolean | null
  splitType: 'me' | 'partner' | 'shared' | null
  pctMe: number | null
  pctPartner: number | null
  notes: string | null
  rationale: string | null
  confidence?: 'high' | 'medium' | 'low'
  evidence?: string[]
  needsReview?: boolean
}

type BulkAiResult = {
  id: number
  suggestionId: number
  merchant: string
  suggestion: AiSuggestion
  appliedFields: string[]
  status: 'suggested' | 'applied' | 'rejected'
}

type AiAuditIssue = {
  id: number
  issueType:
    | 'category_mismatch'
    | 'business_flag_mismatch'
    | 'both'
    | 'uncertain'
  currentCategory: string | null
  suggestedCategory: string | null
  currentBusiness: boolean | null
  suggestedBusiness: boolean | null
  confidence: 'high' | 'medium' | 'low'
  evidence: string[]
  rationale: string | null
}

/** An edit from the bulk bar, before its category path is resolved to an id. */
type BulkEdit = { category: string; patch: TransactionBulkPatch }

type AiAuditResult = AiAuditIssue & {
  merchant: string
  amount: number
  currency: string
  status: 'open' | 'applied' | 'dismissed'
}

/**
 * Stored pct overrides are 0–1 fractions (backend canonical unit); the
 * editors speak percent (0–100), matching RulesPage. Round to 2 decimals to
 * absorb DECIMAL(5,4) float noise (0.3333 -> "33.33").
 */
function pctOverrideToInput(v: number | string | null | undefined): string {
  if (v == null || v === '') return ''
  const n = Number(v)
  if (!Number.isFinite(n)) return ''
  return String(Math.round(n * 10000) / 100)
}

/** True when a non-empty percent input parsed to an out-of-range fraction. */
function isShareInputInvalid(raw: string, parsedFraction: number | null): boolean {
  if (raw.trim() === '') return false
  return (
    parsedFraction == null ||
    !Number.isFinite(parsedFraction) ||
    parsedFraction < 0 ||
    parsedFraction > 1
  )
}

function formatAiSuggestion(suggestion: AiSuggestion): string {
  const parts = [
    suggestion.category ? `Category: ${suggestion.category}` : null,
    suggestion.business !== null ? `Business: ${suggestion.business ? 'yes' : 'no'}` : null,
    suggestion.splitType ? `Split: ${suggestion.splitType}` : null,
    suggestion.pctMe !== null ? `Me: ${suggestion.pctMe}` : null,
    suggestion.pctPartner !== null ? `Partner: ${suggestion.pctPartner}` : null,
    suggestion.notes ? `Notes: ${suggestion.notes}` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'No fields suggested'
}

const DEFAULT_TRANSACTION_CURRENCY = 'CAD'
const TRANSACTION_STATUS_FILTERS: Array<{ value: '' | TransactionStatus; label: string }> = [
  { value: '', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'posted', label: 'Posted' },
  { value: 'cleared', label: 'Cleared' },
]

/**
 * Anchor for default-range calculations: UTC midnight of the user's local
 * calendar day. Keeps the derived YYYY-MM-DD strings stable across timezones
 * (issue #280).
 */
function localTodayUtcMidnight(): Date {
  return fromDateInputValue(todayDateInputValue())!
}

function getYearToDateRange(): { from: string; to: string } {
  const to = localTodayUtcMidnight()
  const from = new Date(Date.UTC(to.getUTCFullYear(), 0, 1))
  return { from: toDateInputValue(from), to: toDateInputValue(to) }
}

export function TransactionsPage() {
  const [page, setPage] = useState(1)
  const [reviewOnly, setReviewOnly] = useSessionState(
    'transactions.reviewOnly',
    false
  )
  const [currency, setCurrency] = useSessionState(
    'transactions.currency',
    DEFAULT_TRANSACTION_CURRENCY
  )
  const [dateFrom, setDateFrom] = useSessionState('transactions.dateFrom', '')
  const [dateTo, setDateTo] = useSessionState('transactions.dateTo', '')
  const [categoryFilter, setCategoryFilter] = useSessionState(
    'transactions.category',
    ''
  )
  const [batchFilter, setBatchFilter] = useSessionState(
    'transactions.batchFilter',
    ''
  )
  const [statusFilter, setStatusFilter] = useSessionState<'' | TransactionStatus>(
    'transactions.status',
    ''
  )
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
  // Labels (issue #270): any-of filter (ids) + bulk apply/remove control.
  const [labelsFilter, setLabelsFilter] = useSessionState<number[]>(
    'transactions.labelsFilter',
    []
  )
  const [bulkLabelId, setBulkLabelId] = useState('')
  const [bulkLabelApplying, setBulkLabelApplying] = useState(false)
  const [bulkCat, setBulkCat] = useState('')
  const [bulkBiz, setBulkBiz] = useState('')
  const [bulkSplit, setBulkSplit] = useState('')
  const [bulkPctMe, setBulkPctMe] = useState('')
  const [bulkPctPartner, setBulkPctPartner] = useState('')
  // Intentionally plain useState: these have no control on the page. They are
  // one-shot from a link, shown as removable chips, and not session-persisted.
  const [idsFilter, setIdsFilter] = useState('')
  const [accountFilter, setAccountFilter] = useState('')
  const [merchantFilter, setMerchantFilter] = useState('')
  const [businessOnly, setBusinessOnly] = useState(false)
  const [enrichmentFilters, setEnrichmentFilters] = useState<EnrichmentFilters>({})
  const [bulkMarkReviewed, setBulkMarkReviewed] = useState(false)
  const [bulkApplying, setBulkApplying] = useState(false)
  const [bulkAllApplying, setBulkAllApplying] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const confirmAction = useConfirm()
  const { showToast, dismissToast } = useToast()
  const { labels: allLabels, refresh: refreshLabels } = useLabels()
  const [res, setRes] = useState<LoadedPage | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [contacts, setContacts] = useState<Contact[]>([])
  // Track which transaction IDs have had a multiway split applied this session
  // (gates the "multiway" row badge without a per-row fetch).
  const [multiwayTxnIds, setMultiwayTxnIds] = useState<Set<number>>(new Set())
  const [aiEnabled, setAiEnabled] = useState(false)
  const [signalsDialogTxnId, setSignalsDialogTxnId] = useState<number | null>(null)
  // Issue #229: per-transaction edit history viewer + restore.
  const [revisionsDialogTxnId, setRevisionsDialogTxnId] = useState<number | null>(null)
  const [categoryHints, setCategoryHints] = useState<CategoryHint[]>([])
  const [hintsError, setHintsError] = useState(false)
  const [attachForTxnId, setAttachForTxnId] = useState<number | null>(null)
  const [itemsDrawer, setItemsDrawer] = useState<{ txnId: number; receipts: ReceiptWithItems[] } | null>(null)
  const [bulkAiBusy, setBulkAiBusy] = useState(false)
  const [bulkAiResults, setBulkAiResults] = useState<BulkAiResult[]>([])
  const [aiAuditBusy, setAiAuditBusy] = useState(false)
  const [aiAuditResults, setAiAuditResults] = useState<AiAuditResult[]>([])
  const [aiAuditMessage, setAiAuditMessage] = useState<string | null>(null)
  const [sortBy, setSortBy] = useState<
    'date' | 'merchant' | 'amount' | 'category' | 'review'
  >('date')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')
  const receiptFileRef = useRef<HTMLInputElement>(null)
  const { attachAndAnalyze, error: attachErr } = useAttachAndAnalyzeReceipt(async () => {
    notifyReceiptsChanged()
    await load()
  })
  const loadRequestRef = useRef(0)
  const [searchParams, setSearchParams] = useSearchParams()

  /** Replace the whole filter; anything not given goes back to its default. */
  const applyFilters = useCallback(
    (next: Partial<TransactionFilters>) => {
      setPage(1)
      setReviewOnly(next.reviewOnly ?? false)
      setCurrency(next.currency ?? DEFAULT_TRANSACTION_CURRENCY)
      setCategoryFilter(next.category ?? '')
      setDateFrom(next.dateFrom ?? '')
      setDateTo(next.dateTo ?? '')
      setBatchFilter(next.importBatch ?? '')
      setIdsFilter(next.ids ?? '')
      setStatusFilter(next.status ?? '')
      setLabelsFilter(next.labels ?? [])
      setAccountFilter(next.accountId ?? '')
      setMerchantFilter(next.merchant ?? '')
      setBusinessOnly(next.businessOnly ?? false)
      setEnrichmentFilters(next.enrichment ?? {})
    },
    [
      setReviewOnly,
      setCurrency,
      setCategoryFilter,
      setDateFrom,
      setDateTo,
      setBatchFilter,
      setStatusFilter,
      setLabelsFilter,
    ],
  )

  // Consume URL query params on navigation (e.g. when arriving from the
  // Dashboard category chart drill-down, or from the /import batch detail
  // page's "View transactions →" link). The link describes the whole view, so it
  // replaces the session's filters: a leftover currency or category would hide
  // rows the user followed the link to see. After applying, we clear the params
  // so manual filter edits do not fight the URL on subsequent renders.
  useEffect(() => {
    if (!LINK_PARAMS.some((key) => searchParams.has(key))) return
    const param = (key: string) => searchParams.get(key) ?? ''
    const status = param('status')
    const enrichment: EnrichmentFilters = {}
    for (const key of ENRICHMENT_FILTER_KEYS) {
      if (param(key)) enrichment[key] = param(key)
    }
    applyFilters({
      reviewOnly: param('reviewFlag') === 'true',
      businessOnly: param('business') === 'true',
      // '' is every currency: a link that means only one says so.
      currency: param('currency').toUpperCase().slice(0, 3),
      category: param('category'),
      dateFrom: param('dateFrom'),
      dateTo: param('dateTo'),
      importBatch: param('importBatch'),
      ids: param('ids'),
      status: status === 'pending' || status === 'posted' || status === 'cleared' ? status : '',
      accountId: param('accountId'),
      merchant: param('merchant'),
      enrichment,
    })
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams, applyFilters])

  useEffect(() => {
    void getJson<Contact[]>('/api/contacts')
      .then(setContacts)
      .catch(() => {})
  }, [])

  useEffect(() => {
    void getJson<{ openai: boolean }>('/api/ai/status')
      .then((s) => setAiEnabled(s.openai))
      .catch(() => setAiEnabled(false))
  }, [])

  useEffect(() => {
    void getJson<{ categories: CategoryHint[] }>('/api/transactions/category-hints')
      .then((data) => { setCategoryHints(data.categories); setHintsError(false) })
      .catch(() => { setCategoryHints([]); setHintsError(true) })
  }, [])

  // Per-issue-262: detect an impossible date range and surface inline guidance.
  // Apply-style actions are gated on this so users don't chase missing data
  // caused by a bad filter.
  const dateRangeInvalid = useMemo(() => {
    const from = dateFrom.trim()
    const to = dateTo.trim()
    if (!from || !to) return false
    return from > to
  }, [dateFrom, dateTo])

  const filter = useMemo(
    () =>
      buildTransactionFilter({
        reviewOnly,
        businessOnly,
        currency,
        category: categoryFilter,
        dateFrom,
        dateTo,
        importBatch: batchFilter,
        ids: idsFilter,
        status: statusFilter,
        labels: labelsFilter,
        accountId: accountFilter,
        merchant: merchantFilter,
        enrichment: enrichmentFilters,
      }),
    [
      reviewOnly,
      currency,
      categoryFilter,
      dateFrom,
      dateTo,
      batchFilter,
      idsFilter,
      statusFilter,
      labelsFilter,
      accountFilter,
      merchantFilter,
      businessOnly,
      enrichmentFilters,
    ],
  )

  const load = useCallback(async () => {
    const requestId = ++loadRequestRef.current
    setLoading(true)
    setErr(null)
    // Skip the load when the date range is impossible — return zero results
    // would just confuse the user. The inline error under the To input tells
    // them what to fix.
    if (dateRangeInvalid) {
      setRes({ data: [], page, pageSize: 25, total: 0, filter })
      setLoading(false)
      return
    }
    try {
      const query = transactionFilterQuery(filter, { page: String(page), pageSize: '25' })
      const data = await getJson<Paginated<Transaction>>(`/api/transactions?${query}`)
      if (loadRequestRef.current === requestId) {
        setRes({ ...data, filter })
        // A selected row can leave the list, e.g. once it is reviewed. Unselect
        // it, or the next bulk edit would write to a row nobody can see.
        const listed = new Set(data.data.map((row) => row.id))
        setSelectedIds((prev) => new Set([...prev].filter((id) => listed.has(id))))
      }
    } catch (e) {
      if (loadRequestRef.current === requestId) {
        setErr(e instanceof Error ? e.message : 'Error')
      }
    } finally {
      if (loadRequestRef.current === requestId) {
        setLoading(false)
      }
    }
  }, [page, filter, dateRangeInvalid])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    setPage(1)
  }, [filter])

  useEffect(() => {
    setSelectedIds(new Set())
    setBulkAiResults([])
    setAiAuditResults([])
    setAiAuditMessage(null)
  }, [page, filter])

  async function saveRow(id: number, patch: Record<string, unknown>) {
    await patchJson<Transaction>(`/api/transactions/${id}`, patch)
    await load()
    // FIX 2: best-effort refresh so a picker-auto-created path becomes
    // selectable in the cloud picker without a full page reload.
    void refreshCategoryPaths().catch(() => {})
  }

  async function createContact(name: string): Promise<Contact> {
    const c = await postJson<Contact>('/api/contacts', { name })
    setContacts((prev) => [...prev, c].sort((a, b) => a.name.localeCompare(b.name)))
    return c
  }

  function toggleSelected(id: number) {
    setSelectedIds((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  function selectAllOnPage() {
    const rows = sortedRows
    const ids = rows.map((t) => t.id)
    setSelectedIds((prev) => {
      const allOnPage = ids.length > 0 && ids.every((id) => prev.has(id))
      if (allOnPage) return new Set()
      return new Set(ids)
    })
  }

  const sortedRows = useMemo(() => {
    const rows = [...(res?.data ?? [])]
    const dir = sortDir === 'asc' ? 1 : -1
    rows.sort((a, b) => {
      if (sortBy === 'date') {
        return a.date.localeCompare(b.date) * dir
      }
      if (sortBy === 'merchant') {
        return a.merchantClean.localeCompare(b.merchantClean) * dir
      }
      if (sortBy === 'amount') {
        return (Number(a.amount) - Number(b.amount)) * dir
      }
      if (sortBy === 'category') {
        return (a.finalCategory ?? '').localeCompare(b.finalCategory ?? '') * dir
      }
      if (sortBy === 'review') {
        return (Number(a.reviewFlag) - Number(b.reviewFlag)) * dir
      }
      return 0
    })
    return rows
  }, [res?.data, sortBy, sortDir])

  /**
   * The bulk bar's edit, or null when it is empty or invalid. The category stays
   * a picker path here; {@link resolveBulkEdit} turns it into an id on apply.
   */
  function readBulkEdit(): BulkEdit | null {
    const category = bulkCat.trim()
    const patch: TransactionBulkPatch = {}
    if (bulkBiz === 'true' || bulkBiz === 'false')
      patch.businessOverride = bulkBiz === 'true'
    if (bulkSplit === 'me' || bulkSplit === 'partner' || bulkSplit === 'shared')
      patch.splitOverride = bulkSplit
    // Inputs are percent (0–100); the API stores 0–1 fractions.
    if (bulkPctMe.trim()) {
      const n = Number(bulkPctMe)
      if (!Number.isFinite(n) || n < 0 || n > 100) return null
      patch.pctMeOverride = n / 100
    }
    if (bulkPctPartner.trim()) {
      const n = Number(bulkPctPartner)
      if (!Number.isFinite(n) || n < 0 || n > 100) return null
      patch.pctPartnerOverride = n / 100
    }
    if (bulkMarkReviewed) patch.reviewFlag = false
    return category || Object.keys(patch).length ? { category, patch } : null
  }

  async function resolveBulkEdit({ category, patch }: BulkEdit): Promise<TransactionBulkPatch> {
    return category ? { ...patch, ...(await resolveCategoryPatch(category)) } : patch
  }

  /** Clear the bulk bar after its edit was written, and show the new state. */
  async function finishBulkEdit() {
    setBulkCat('')
    setBulkBiz('')
    setBulkSplit('')
    setBulkPctMe('')
    setBulkPctPartner('')
    setBulkMarkReviewed(false)
    setSelectedIds(new Set())
    await load()
    // Best-effort: the edit may have created the category it names.
    void refreshCategoryPaths().catch(() => {})
  }

  const quickRanges = useMemo(
    () => [
      { key: '30d', label: '30 days', ...getRelativeDateRange(30) },
      { key: '90d', label: '90 days', ...getRelativeDateRange(90) },
      { key: 'ytd', label: 'YTD', ...getYearToDateRange() },
      { key: 'all', label: 'All time', from: '', to: '' },
    ],
    []
  )

  const activeQuickRange = useMemo(
    () =>
      quickRanges.find((range) => range.from === dateFrom && range.to === dateTo)?.key ??
      null,
    [quickRanges, dateFrom, dateTo]
  )

  const pageCount = sortedRows.length
  const totalCount = res?.total ?? 0
  // "Apply to all matching" writes to the rows of the loaded list, so it waits
  // until that list belongs to the filter on screen.
  const listIsCurrent =
    !loading && res != null && JSON.stringify(res.filter) === JSON.stringify(filter)
  const bulkEdit = readBulkEdit()
  const totalPages = res ? Math.max(1, Math.ceil(res.total / res.pageSize)) : 1
  const reviewCountOnPage = sortedRows.filter((t) => t.reviewFlag).length
  const receiptCountOnPage = sortedRows.reduce(
    (sum, row) => sum + (row.receiptCount ?? 0),
    0
  )
  const filteredSummaryLabel =
    dateFrom && dateTo
      ? `${dateFrom} to ${dateTo}`
      : dateFrom
        ? `From ${dateFrom}`
        : dateTo
          ? `Up to ${dateTo}`
          : 'All dates'
  const { paths: categoryPaths, refresh: refreshCategoryPaths } = useCategoryPaths()
  const { tree: categoryTree } = useCategoryTree()
  const pathById = useMemo(() => buildPathById(categoryTree), [categoryTree])
  // Use full category paths from the category tree for the row picker.
  // Fall back to the legacy hint labels while the tree is loading (first render).
  const categoryLabels = categoryPaths.length > 0
    ? categoryPaths
    : categoryHints.map((hint) => hint.label)
  const hasCustomCurrency = currency !== DEFAULT_TRANSACTION_CURRENCY
  const accountFilterName =
    res?.data.find((row) => String(row.accountId) === accountFilter)?.account?.name ??
    `#${accountFilter}`
  const activeFilters = useMemo(
    () =>
      [
        reviewOnly
          ? {
              key: 'review',
              label: 'Review only',
              clear: () => {
                setPage(1)
                setReviewOnly(false)
              },
            }
          : null,
        hasCustomCurrency
          ? {
              key: 'currency',
              label: currency || 'All currencies',
              clear: () => {
                setPage(1)
                setCurrency(DEFAULT_TRANSACTION_CURRENCY)
              },
            }
          : null,
        categoryFilter.trim()
          ? {
              key: 'category',
              label: `Category: ${categoryFilter.trim()}`,
              clear: () => {
                setPage(1)
                setCategoryFilter('')
              },
            }
          : null,
        merchantFilter
          ? {
              key: 'merchant',
              label: `Merchant: ${merchantFilter}`,
              clear: () => setMerchantFilter(''),
            }
          : null,
        businessOnly
          ? {
              key: 'business',
              label: 'Business only',
              clear: () => setBusinessOnly(false),
            }
          : null,
        accountFilter
          ? {
              key: 'account',
              label: `Account: ${accountFilterName}`,
              clear: () => setAccountFilter(''),
            }
          : null,
        dateFrom || dateTo
          ? {
              key: 'date',
              label: filteredSummaryLabel,
              clear: () => {
                setPage(1)
                setDateFrom('')
                setDateTo('')
              },
            }
          : null,
        batchFilter.trim()
          ? {
              key: 'batch',
              label: `Batch: ${batchFilter.trim()}`,
              clear: () => {
                setPage(1)
                setBatchFilter('')
              },
              // Drill-back: clicking the label navigates to the batch
              // detail. The × clear button stays on the chip for clearing
              // the filter without leaving the page.
              href: `/import/${encodeURIComponent(batchFilter.trim())}`,
            }
          : null,
        idsFilter.trim()
          ? {
              key: 'ids',
              label: `IDs: ${idsFilter.trim().length > 40 ? idsFilter.trim().slice(0, 40) + '…' : idsFilter.trim()}`,
              clear: () => {
                setPage(1)
                setIdsFilter('')
              },
            }
          : null,
        statusFilter
          ? {
              key: 'status',
              label: `Status: ${TRANSACTION_STATUS_FILTERS.find((option) => option.value === statusFilter)?.label ?? statusFilter}`,
              clear: () => {
                setPage(1)
                setStatusFilter('')
              },
            }
          : null,
        labelsFilter.length > 0
          ? {
              key: 'labels',
              label: `Labels: ${labelsFilter
                .map((id) => allLabels.find((l) => l.id === id)?.name ?? `#${id}`)
                .join(', ')}`,
              clear: () => {
                setPage(1)
                setLabelsFilter([])
              },
            }
          : null,
        ...ENRICHMENT_FILTER_KEYS.map((key) => {
          const value = enrichmentFilters[key]
          return value
            ? {
                key,
                label: `${ENRICHMENT_FILTER_LABELS[key]}: ${value === '(none)' ? 'none' : value}`,
                clear: () => setEnrichmentFilters((prev) => ({ ...prev, [key]: undefined })),
              }
            : null
        }),
      ].filter(Boolean) as Array<{
        key: string
        label: string
        clear: () => void
        href?: string
      }>,
    [
      reviewOnly,
      hasCustomCurrency,
      currency,
      categoryFilter,
      filteredSummaryLabel,
      dateFrom,
      dateTo,
      batchFilter,
      idsFilter,
      statusFilter,
      labelsFilter,
      allLabels,
      merchantFilter,
      businessOnly,
      accountFilter,
      accountFilterName,
      enrichmentFilters,
      setReviewOnly,
      setCurrency,
      setCategoryFilter,
      setDateFrom,
      setDateTo,
      setBatchFilter,
      setIdsFilter,
      setStatusFilter,
      setLabelsFilter,
    ]
  )

  const currentFilterSnapshot = useMemo<SavedFilter['filterJson']>(() => ({
    ...(reviewOnly ? { reviewOnly: true } : {}),
    // Kept when blank: that means every currency, while a missing key means CAD.
    currency,
    ...(dateFrom ? { dateFrom } : {}),
    ...(dateTo ? { dateTo } : {}),
    ...(categoryFilter ? { categoryFilter } : {}),
    ...(batchFilter ? { batchFilter } : {}),
    ...(statusFilter ? { statusFilter } : {}),
    ...(labelsFilter.length > 0 ? { labelsFilter } : {}),
  }), [reviewOnly, currency, dateFrom, dateTo, categoryFilter, batchFilter, statusFilter, labelsFilter])

  function applySavedFilter(filterJson: SavedFilter['filterJson']) {
    const text = (key: string) => {
      const value = filterJson[key]
      return typeof value === 'string' ? value : undefined
    }
    applyFilters({
      reviewOnly: filterJson.reviewOnly === true,
      currency: text('currency'),
      dateFrom: text('dateFrom'),
      dateTo: text('dateTo'),
      category: text('categoryFilter'),
      importBatch: text('batchFilter'),
      status: text('statusFilter') as TransactionFilters['status'] | undefined,
      labels: Array.isArray(filterJson.labelsFilter) ? filterJson.labelsFilter : undefined,
    })
  }

  async function openItemsDrawer(txnId: number) {
    setErr(null)
    try {
      const receipts = await getJson<ReceiptWithItems[]>(`/api/transactions/${txnId}/receipts`)
      setItemsDrawer({ txnId, receipts })
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load receipt items')
    }
  }

  async function reloadItemsDrawer() {
    if (!itemsDrawer) return
    const txnId = itemsDrawer.txnId
    const receipts = await getJson<ReceiptWithItems[]>(`/api/transactions/${txnId}/receipts`)
    setItemsDrawer(current => current ? { txnId, receipts } : null)
  }

  async function onExtractReceipt(receiptId: number) {
    await postJson(`/api/receipts/${receiptId}/analyze`, {})
    await reloadItemsDrawer()
  }

  async function onReceiptPicked(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    const tid = attachForTxnId
    setAttachForTxnId(null)
    e.target.value = ''
    if (!file || tid == null) return
    setErr(null)
    await attachAndAnalyze(file, tid)
  }

  async function applyBulkAi() {
    if (selectedIds.size === 0) return
    setBulkAiBusy(true)
    setErr(null)
    setBulkAiResults([])
    try {
      const out = await postJson<{
        results: Array<{ id: number; suggestionId: number; suggestion: AiSuggestion }>
      }>('/api/ai/transactions/suggest', { ids: [...selectedIds] })
      const nextBulkAiResults: BulkAiResult[] = []
      for (const { id, suggestionId, suggestion } of out.results) {
        const appliedFields: string[] = []
        if (suggestion.category != null) {
          appliedFields.push('category')
        }
        if (suggestion.business !== null && suggestion.business !== undefined) {
          appliedFields.push('business')
        }
        if (suggestion.splitType != null) {
          appliedFields.push('split')
        }
        if (suggestion.pctMe != null) {
          appliedFields.push('my share')
        }
        if (suggestion.pctPartner != null) {
          appliedFields.push('partner share')
        }
        if (suggestion.notes != null) {
          appliedFields.push('notes')
        }
        const txn = res?.data.find((row) => row.id === id)
        nextBulkAiResults.push({
          id,
          suggestionId,
          merchant: txn?.merchantClean ?? `Transaction ${id}`,
          suggestion,
          appliedFields,
          status: 'suggested',
        })
      }
      setBulkAiResults(nextBulkAiResults)
      setSelectedIds(new Set())
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'AI suggest failed')
    } finally {
      setBulkAiBusy(false)
    }
  }

  async function applyAiSuggestion(result: BulkAiResult) {
    setErr(null)
    try {
      await postJson(`/api/ai/suggestions/${result.suggestionId}/apply`)
      setBulkAiResults((prev) =>
        prev.map((row) =>
          row.suggestionId === result.suggestionId ? { ...row, status: 'applied' } : row
        )
      )
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not apply AI suggestion')
    }
  }

  async function runAiAudit() {
    if (selectedIds.size === 0) return
    setAiAuditBusy(true)
    setErr(null)
    setAiAuditResults([])
    setAiAuditMessage(null)
    try {
      const out = await postJson<{ auditId: number; issues: AiAuditIssue[] }>(
        '/api/ai/transactions/audit',
        { ids: [...selectedIds] }
      )
      const byId = new Map((res?.data ?? []).map((row) => [row.id, row]))
      setAiAuditResults(
        out.issues.map((issue) => {
          const txn = byId.get(issue.id)
          return {
            ...issue,
            merchant: txn?.merchantClean ?? `Transaction ${issue.id}`,
            amount: Number(txn?.amount ?? 0),
            currency: txn?.currency ?? currency,
            status: 'open',
          }
        })
      )
      if (out.issues.length === 0) {
        setAiAuditMessage('AI audit found no likely category or business flag issues.')
      }
      setSelectedIds(new Set())
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'AI audit failed')
    } finally {
      setAiAuditBusy(false)
    }
  }

  async function applyAiAuditIssue(result: AiAuditResult) {
    const patch: Record<string, unknown> = { reviewFlag: false }
    const category =
      result.suggestedCategory !== result.currentCategory ? result.suggestedCategory : null
    if (
      result.suggestedBusiness != null &&
      result.suggestedBusiness !== result.currentBusiness
    ) {
      patch.businessOverride = result.suggestedBusiness
    }
    if (!category && Object.keys(patch).length === 1) {
      setAiAuditResults((prev) =>
        prev.map((row) =>
          row.id === result.id ? { ...row, status: 'dismissed' } : row
        )
      )
      return
    }
    setErr(null)
    try {
      if (category) Object.assign(patch, await resolveCategoryPatch(category))
      await patchJson<Transaction>(`/api/transactions/${result.id}`, patch)
      setAiAuditResults((prev) =>
        prev.map((row) =>
          row.id === result.id ? { ...row, status: 'applied' } : row
        )
      )
      await load()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not apply audit correction')
    }
  }

  function dismissAiAuditIssue(result: AiAuditResult) {
    setAiAuditResults((prev) =>
      prev.map((row) =>
        row.id === result.id ? { ...row, status: 'dismissed' } : row
      )
    )
  }

  async function rejectAiSuggestion(result: BulkAiResult) {
    setErr(null)
    try {
      await postJson(`/api/ai/suggestions/${result.suggestionId}/reject`)
      setBulkAiResults((prev) =>
        prev.map((row) =>
          row.suggestionId === result.suggestionId ? { ...row, status: 'rejected' } : row
        )
      )
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not reject AI suggestion')
    }
  }

  async function applyBulk() {
    if (!bulkEdit || selectedIds.size === 0) return
    setBulkApplying(true)
    setErr(null)
    try {
      await postJson<{ updated: number }>('/api/transactions/bulk-patch', {
        ids: [...selectedIds],
        patch: await resolveBulkEdit(bulkEdit),
      })
      await finishBulkEdit()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Bulk update failed')
    } finally {
      setBulkApplying(false)
    }
  }

  /**
   * Bulk apply/remove a label across the selected transactions (issue #270).
   * On apply, toasts "Applied <label> to N transactions."; on remove, a
   * matching confirmation. Reloads so the per-row chips reflect the change.
   */
  async function applyBulkLabel(op: 'apply' | 'remove') {
    const labelId = Number(bulkLabelId)
    if (!Number.isInteger(labelId) || labelId <= 0 || selectedIds.size === 0) return
    const label = allLabels.find((l) => l.id === labelId)
    setBulkLabelApplying(true)
    setErr(null)
    try {
      const res = await postJson<{ affected: number }>(
        '/api/transactions/bulk/labels',
        { transactionIds: [...selectedIds], labelId, op },
      )
      const n = res.affected
      const labelName = label?.name ?? 'label'
      showToast({
        title:
          op === 'apply'
            ? `Applied ${labelName} to ${n} transaction${n === 1 ? '' : 's'}.`
            : `Removed ${labelName} from ${n} transaction${n === 1 ? '' : 's'}.`,
        variant: 'success',
      })
      await Promise.all([load(), refreshLabels()])
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Couldn't update labels. Try again.")
    } finally {
      setBulkLabelApplying(false)
    }
  }

  function describeBulkEdit({ category, patch }: BulkEdit): string {
    const parts: string[] = []
    if (category) parts.push(`category=${category}`)
    if (typeof patch.businessOverride === 'boolean')
      parts.push(`business=${patch.businessOverride ? 'yes' : 'no'}`)
    if (typeof patch.splitOverride === 'string') parts.push(`split=${patch.splitOverride}`)
    if (typeof patch.pctMeOverride === 'number')
      parts.push(`pct me=${pctOverrideToInput(patch.pctMeOverride)}%`)
    if (typeof patch.pctPartnerOverride === 'number')
      parts.push(`pct partner=${pctOverrideToInput(patch.pctPartnerOverride)}%`)
    if (patch.reviewFlag === false) parts.push('mark reviewed')
    return parts.length ? parts.join(', ') : 'no fields'
  }

  /**
   * Downloads a CSV of every row matching the current filter. The body is read
   * into memory first, so a failed or wrong response never becomes a file and
   * the toast can say how many rows were exported.
   */
  async function handleExport() {
    if (exportBusy) return
    setExportBusy(true)
    const toastId = showToast({
      title: 'Exporting…',
      durationMs: 60000, // keep visible until resolved
    })
    try {
      const csv = await getFile(
        `/api/transactions/export?${transactionFilterQuery(filter)}`,
        'text/csv',
      )
      const lines = (await csv.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
      // lines[0] is the header; data rows start from index 1
      const rowCount = Math.max(0, lines.length - 1)
      downloadBlob(`cashflow-transactions-${todayDateInputValue()}.csv`, csv)
      dismissToast(toastId)
      showToast({
        title: `Exported ${rowCount} row${rowCount === 1 ? '' : 's'}.`,
        variant: 'success',
      })
    } catch (e) {
      dismissToast(toastId)
      showToast({
        title: "Couldn't export. Try again.",
        description: e instanceof ApiError ? e.message : undefined,
        variant: 'destructive',
      })
    } finally {
      setExportBusy(false)
    }
  }

  /**
   * Applies the current bulk-bar patch to every transaction matching the
   * active filter — not just the rows the user has manually selected on this
   * page. The user is shown a destructive-style prompt with the row count
   * before any write happens. The request carries the filter the list was loaded
   * with and that count; the server refuses with 409 when it finds a different
   * number of rows, and with 422 above its cap.
   */
  async function applyBulkToAllMatching() {
    if (!bulkEdit || !res || !listIsCurrent) return
    const { filter: loadedFilter, total } = res
    if (total === 0) {
      showToast({
        title: 'Nothing to update',
        description: 'The current filter has no matching transactions.',
        variant: 'warning',
      })
      return
    }
    const ok = await confirmAction({
      title: `Apply to all ${total} matching transactions?`,
      description: `Patch [${describeBulkEdit(bulkEdit)}] will be written to every transaction matching the active filter across all pages.`,
      confirmLabel: `Apply to ${total}`,
      cancelLabel: 'Back',
      destructive: true,
    })
    if (!ok) return
    setBulkAllApplying(true)
    setErr(null)
    try {
      const request: BulkPatchFilterRequest = {
        filter: loadedFilter,
        expectedCount: total,
        patch: await resolveBulkEdit(bulkEdit),
      }
      const result = await postJson<BulkPatchFilterResponse>(
        '/api/transactions/bulk-patch-filter',
        request,
      )
      await finishBulkEdit()
      showToast({
        title: `Updated ${result.updated} transactions`,
        variant: 'success',
      })
    } catch (e) {
      const status = e instanceof ApiError ? e.status : null
      const message = e instanceof Error ? e.message : 'Bulk update across filter failed'
      if (status === 409 || status === 422) {
        showToast({
          title: status === 409 ? 'The list has changed' : 'Too many matching transactions',
          description: message,
          variant: 'warning',
          durationMs: 8000,
        })
        if (status === 409) await load()
      } else {
        setErr(message)
      }
    } finally {
      setBulkAllApplying(false)
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Transactions"
        description="Import statements, review classifications, and clean up overrides in one place."
      />
      <input
        ref={receiptFileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        capture="environment"
        style={{ display: 'none' }}
        aria-hidden
        onChange={onReceiptPicked}
      />

      <Grid minItemWidth={160} gap="md" responsiveFloor={false} className="mb-4">
        <StatCard label="Filtered rows" value={totalCount} hint={filteredSummaryLabel} />
        <StatCard label="This page" value={pageCount} hint={`Page ${page} of ${totalPages}`} />
        <StatCard label="Needs review" value={reviewCountOnPage} hint="Rows flagged on the current page" />
        <StatCard label="Selected" value={selectedIds.size} hint="Rows in the current bulk selection" />
        <StatCard label="Receipts" value={receiptCountOnPage} hint="Attachments on the current page" />
      </Grid>


      <Card className="mb-4">
        <SectionHeader
          title="Browse and review"
          description="Filter the ledger, sort the current page, and jump straight into bulk updates when you need them."
          actions={
            <>
              <Badge variant="count">
                {reviewOnly ? 'Review queue' : 'All transactions'}
              </Badge>
              <Badge variant="count">
                {currency || 'All currencies'}
              </Badge>
            </>
          }
        />
        <div className="quickFilters" aria-label="Quick transaction date ranges">
          {quickRanges.map((range) => (
            <Button
              key={range.key}
              type="button"
              variant="secondary"
              size="sm"
              className="quickFilterButton"
              aria-pressed={activeQuickRange === range.key}
              onClick={() => {
                setDateFrom(range.from)
                setDateTo(range.to)
              }}
            >
              {range.label}
            </Button>
          ))}
        </div>
        <div className="quickFilters" aria-label="Transaction status filters">
          {TRANSACTION_STATUS_FILTERS.map((option) => (
            <Button
              key={option.value || 'all'}
              type="button"
              variant="secondary"
              size="sm"
              className="quickFilterButton"
              aria-pressed={statusFilter === option.value}
              onClick={() => {
                setPage(1)
                setStatusFilter(option.value)
              }}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <Grid minItemWidth={180} fill gap="md" className="mb-3">
          <Label className="transactionsCheckTile">
            <span>Review only</span>
            <Input
              className="size-4 w-auto shadow-none"
              type="checkbox"
              checked={reviewOnly}
              onChange={(e) => {
                setPage(1)
                setReviewOnly(e.target.checked)
              }}
            />
          </Label>
          <Label>
            Currency
            <Input
              value={currency}
              onChange={(e) => {
                setPage(1)
                setCurrency(e.target.value.toUpperCase())
              }}
              placeholder="e.g. CAD"
              maxLength={3}
            />
          </Label>
          <Label className="transactionsCategoryField">
            Category
            <CategoryCloudPicker
              className="transactionsCategoryPicker"
              cloudClassName="transactionsCategoryPickerCloud"
              itemClassName="transactionsCategoryPickerItem"
              value={categoryFilter}
              onChange={(value) => {
                setPage(1)
                setCategoryFilter(value)
              }}
              options={categoryLabels}
              placeholder="e.g. Groceries"
            />
            {hintsError && (
              <span className="text-xs text-muted-foreground">Hints unavailable</span>
            )}
          </Label>
          <Label>
            From
            <Input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setPage(1)
                setDateFrom(e.target.value)
              }}
            />
          </Label>
          <Label>
            To
            <Input
              type="date"
              value={dateTo}
              aria-invalid={dateRangeInvalid ? true : undefined}
              aria-describedby={dateRangeInvalid ? 'transactions-date-range-error' : undefined}
              onChange={(e) => {
                setPage(1)
                setDateTo(e.target.value)
              }}
            />
            {dateRangeInvalid && (
              <span
                id="transactions-date-range-error"
                className="text-danger"
                role="alert"
              >
                End date must be on or after start date.
              </span>
            )}
          </Label>
          <Label>
            Import batch
            <Input
              value={batchFilter}
              onChange={(e) => {
                setPage(1)
                setBatchFilter(e.target.value)
              }}
              placeholder="exact batch label"
            />
          </Label>
          {/* Labels filter (issue #270, AC #11): multi-select, any-of. Hidden
              entirely when the household has no labels yet. */}
          {allLabels.length > 0 && (
            <fieldset className="transactionsLabelFilter" aria-label="Filter by labels">
              <legend className="text-sm">Labels</legend>
              <div className="flex flex-wrap gap-2">
                {allLabels.map((label) => {
                  const checked = labelsFilter.includes(label.id)
                  return (
                    <label
                      key={label.id}
                      className="inline-flex items-center gap-1 rounded-full border border-transparent bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                      style={labelChipStyle(label.color)}
                    >
                      <input
                        type="checkbox"
                        className="size-3"
                        checked={checked}
                        onChange={(e) => {
                          setPage(1)
                          setLabelsFilter((prev) =>
                            e.target.checked
                              ? [...prev, label.id]
                              : prev.filter((id) => id !== label.id),
                          )
                        }}
                      />
                      {label.name}
                    </label>
                  )
                })}
              </div>
            </fieldset>
          )}
          <Label>
            Sort by
            <NativeSelect
              value={sortBy}
              onChange={(e) =>
                setSortBy(
                  e.target.value as
                    | 'date'
                    | 'merchant'
                    | 'amount'
                    | 'category'
                    | 'review'
                  )
              }
            >
              <option value="date">Date</option>
              <option value="merchant">Merchant</option>
              <option value="amount">Amount</option>
              <option value="category">Category</option>
              <option value="review">Review flag</option>
            </NativeSelect>
          </Label>
          <Label>
            Direction
            <NativeSelect
              value={sortDir}
              onChange={(e) => setSortDir(e.target.value as 'asc' | 'desc')}
            >
              <option value="desc">Descending</option>
              <option value="asc">Ascending</option>
            </NativeSelect>
          </Label>
        </Grid>
          <div className="mb-3 flex flex-wrap items-center gap-3 mt-3">
          {activeFilters.length > 0 && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => applyFilters({})}
            >
              Clear filters
            </Button>
          )}
          <SavedFiltersDropdown
            currentFilter={currentFilterSnapshot}
            onApply={applySavedFilter}
          />
          <Button type="button" variant="secondary" onClick={() => void load()} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => void handleExport()}
            disabled={exportBusy}
            aria-label="Export transactions as CSV"
          >
            {exportBusy ? 'Exporting…' : 'Export'}
          </Button>
        </div>
        {activeFilters.length > 0 ? (
          <div className="transactionsFilterPills" aria-label="Active filters">
            {activeFilters.map((filter) =>
              filter.href ? (
                <span
                  key={filter.key}
                  className="transactionsFilterPill transactionsFilterPill--link"
                >
                  <Link
                    to={filter.href}
                    className="transactionsFilterPill__label"
                    title={`Open ${filter.label.toLowerCase()}`}
                  >
                    {filter.label}
                  </Link>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={filter.clear}
                    className="transactionsFilterPill__clear"
                    aria-label={`Clear ${filter.label}`}
                  >
                    ×
                  </Button>
                </span>
              ) : (
                <Button
                  key={filter.key}
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="transactionsFilterPill"
                  onClick={filter.clear}
                >
                  <span>{filter.label}</span>
                  <span aria-hidden>×</span>
                </Button>
              )
            )}
          </div>
        ) : (
          <p className="mb-0 mt-2 text-sm leading-6 text-muted-foreground">
            Showing the default view: {DEFAULT_TRANSACTION_CURRENCY}, all categories,
            all dates.
          </p>
        )}
        {aiEnabled ? (
          <p className="mb-0 mt-2 text-sm leading-6 text-muted-foreground">
            OpenAI is configured. Use <strong>AI</strong> on a row or{' '}
            <strong>AI fill selected</strong> when you want the page to help with
            categorization; use <strong>AI audit selected</strong> to look for
            mislabeled categories or business flags.
          </p>
        ) : (
          <p className="mb-0 mt-2 text-sm leading-6 text-muted-foreground">
            Set <code>OPENAI_API_KEY</code> in <code>backend/.env</code> to enable
            AI suggestions and receipt vision.
          </p>
        )}
      </Card>
      {(err || attachErr) && <Alert variant="error" className="mb-4">{err || attachErr}</Alert>}
      {aiAuditMessage && <p className="uploadMsg">{aiAuditMessage}</p>}
      {bulkAiResults.length > 0 && (
        <section className="card aiVisibilityPanel" aria-label="Latest bulk AI results">
          <div className="aiVisibilityHeader">
            <strong>Latest AI fill</strong>
            <span className="text-xs leading-6 text-muted-foreground">
              Review {bulkAiResults.length} suggestion
              {bulkAiResults.length === 1 ? '' : 's'} before applying.
            </span>
          </div>
          <div className="aiVisibilityList">
            {bulkAiResults.slice(0, 6).map((result) => (
              <article key={result.id} className="aiVisibilityItem">
                <div className="aiVisibilityItemHeader">
                  <strong>{result.merchant}</strong>
                  <span className="text-sm leading-6 text-muted-foreground">#{result.id}</span>
                </div>
                <p>{formatAiSuggestion(result.suggestion)}</p>
                <p className="mb-4 text-sm leading-6 text-muted-foreground">
                  Fields:{' '}
                  {result.appliedFields.length
                    ? result.appliedFields.join(', ')
                    : 'nothing'}
                </p>
                <p className="mb-4 text-sm leading-6 text-muted-foreground">
                  Confidence: {result.suggestion.confidence ?? 'medium'}
                  {result.suggestion.needsReview ? ' · needs review' : ''}
                </p>
                {result.suggestion.evidence?.length ? (
                  <p className="mb-4 text-sm leading-6 text-muted-foreground">Evidence: {result.suggestion.evidence.join(', ')}</p>
                ) : null}
                {result.suggestion.rationale ? (
                  <p className="mb-4 text-sm leading-6 text-muted-foreground">{result.suggestion.rationale}</p>
                ) : null}
                <div className="mb-3 flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={result.status !== 'suggested'}
                    onClick={() => void applyAiSuggestion(result)}
                  >
                    {result.status === 'applied' ? 'Applied' : 'Apply'}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={result.status !== 'suggested'}
                    onClick={() => void rejectAiSuggestion(result)}
                  >
                    {result.status === 'rejected' ? 'Rejected' : 'Reject'}
                  </Button>
                </div>
              </article>
            ))}
          </div>
          {bulkAiResults.length > 6 ? (
            <p className="mb-0 text-xs leading-6 text-muted-foreground">
              {bulkAiResults.length - 6} more result
              {bulkAiResults.length - 6 === 1 ? '' : 's'} applied.
            </p>
          ) : null}
        </section>
      )}
      {aiAuditResults.length > 0 && (
        <section className="card aiVisibilityPanel" aria-label="Latest AI audit results">
          <div className="aiVisibilityHeader">
            <strong>AI audit findings</strong>
            <span className="text-xs leading-6 text-muted-foreground">
              {aiAuditResults.filter((row) => row.status === 'open').length} open ·{' '}
              {aiAuditResults.length} total
            </span>
          </div>
          <div className="aiVisibilityList">
            {aiAuditResults.slice(0, 8).map((result) => (
              <article key={result.id} className="aiVisibilityItem">
                <div className="aiVisibilityItemHeader">
                  <strong>{result.merchant}</strong>
                  <span className="text-sm leading-6 text-muted-foreground">#{result.id}</span>
                </div>
                <p>
                  {result.issueType.replaceAll('_', ' ')} ·{' '}
                  {formatMoney(Math.abs(result.amount), result.currency)}
                </p>
                <p className="mb-4 text-sm leading-6 text-muted-foreground">
                  Category:{' '}
                  {result.currentCategory ?? 'Uncategorized'}
                  {result.suggestedCategory &&
                  result.suggestedCategory !== result.currentCategory
                    ? ` → ${result.suggestedCategory}`
                    : ''}
                </p>
                <p className="mb-4 text-sm leading-6 text-muted-foreground">
                  Business:{' '}
                  {result.currentBusiness == null
                    ? 'unknown'
                    : result.currentBusiness
                      ? 'yes'
                      : 'no'}
                  {result.suggestedBusiness != null &&
                  result.suggestedBusiness !== result.currentBusiness
                    ? ` → ${result.suggestedBusiness ? 'yes' : 'no'}`
                    : ''}
                </p>
                <p className="mb-4 text-sm leading-6 text-muted-foreground">Confidence: {result.confidence}</p>
                {result.evidence.length ? (
                  <p className="mb-4 text-sm leading-6 text-muted-foreground">Evidence: {result.evidence.join(', ')}</p>
                ) : null}
                {result.rationale ? <p className="mb-4 text-sm leading-6 text-muted-foreground">{result.rationale}</p> : null}
                <div className="mb-3 flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={result.status !== 'open'}
                    onClick={() => void applyAiAuditIssue(result)}
                  >
                    {result.status === 'applied' ? 'Applied' : 'Apply correction'}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={result.status !== 'open'}
                    onClick={() => dismissAiAuditIssue(result)}
                  >
                    {result.status === 'dismissed' ? 'Dismissed' : 'Dismiss'}
                  </Button>
                </div>
              </article>
            ))}
          </div>
          {aiAuditResults.length > 8 ? (
            <p className="mb-0 text-xs leading-6 text-muted-foreground">
              {aiAuditResults.length - 8} more finding
              {aiAuditResults.length - 8 === 1 ? '' : 's'} hidden.
            </p>
          ) : null}
        </section>
      )}
      {(selectedIds.size > 0 || totalCount > 0) && (
        <div className="card bulkBar transactionsBulkCard">
          <div className="transactionsBulkHeader">
            <strong>
              {selectedIds.size > 0
                ? `${selectedIds.size} selected`
                : `${totalCount} matching`}
            </strong>
            <span className="text-xs leading-6 text-muted-foreground">Apply a batch override without opening each row.</span>
          </div>
          {aiEnabled ? (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={bulkAiBusy || aiAuditBusy || selectedIds.size > 15}
                onClick={() => void applyBulkAi()}
                title={
                  selectedIds.size > 15
                    ? 'AI fill supports up to 15 selected rows'
                    : undefined
                }
              >
                {bulkAiBusy ? 'AI…' : 'AI fill selected'}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={bulkAiBusy || aiAuditBusy || selectedIds.size > 25}
                onClick={() => void runAiAudit()}
                title={
                  selectedIds.size > 25
                    ? 'AI audit supports up to 25 selected rows'
                    : undefined
                }
              >
                {aiAuditBusy ? 'Auditing…' : 'AI audit selected'}
              </Button>
            </>
          ) : null}
          <Label>
            Category
            <CategoryCloudPicker
              className="transactionsBulkCategoryPicker"
              cloudClassName="transactionsBulkCategoryCloud"
              itemClassName="transactionsBulkCategoryItem"
              value={bulkCat}
              onChange={setBulkCat}
              options={categoryLabels}
              placeholder="override"
            />
          </Label>
          <Label>
            Business
            <NativeSelect
              value={bulkBiz}
              onChange={(e) => setBulkBiz(e.target.value)}
            >
              <option value="">(no change)</option>
              <option value="true">Yes</option>
              <option value="false">No</option>
            </NativeSelect>
          </Label>
          <Label>
            Split
            <NativeSelect
              value={bulkSplit}
              onChange={(e) => setBulkSplit(e.target.value)}
            >
              <option value="">(no change)</option>
              <option value="me">me</option>
              <option value="partner">partner</option>
              <option value="shared">shared</option>
            </NativeSelect>
          </Label>
          <Label>
            % me
            <Input
              value={bulkPctMe}
              onChange={(e) => setBulkPctMe(e.target.value)}
              style={{ width: 64 }}
              placeholder="50"
            />
          </Label>
          <Label>
            % ptn
            <Input
              value={bulkPctPartner}
              onChange={(e) => setBulkPctPartner(e.target.value)}
              style={{ width: 64 }}
              placeholder="50"
            />
          </Label>
          <Label className="checkRow">
            <Input
              className="size-4 w-auto shadow-none"
              type="checkbox"
              checked={bulkMarkReviewed}
              onChange={(e) => setBulkMarkReviewed(e.target.checked)}
            />{' '}
            Mark reviewed
          </Label>
          {/* Bulk label apply/remove (issue #270). Only meaningful with a
              selection and at least one label. */}
          {allLabels.length > 0 && (
            <Label>
              Label
              <div className="flex items-center gap-1">
                <NativeSelect
                  value={bulkLabelId}
                  onChange={(e) => setBulkLabelId(e.target.value)}
                  aria-label="Bulk label"
                >
                  <option value="">(choose)</option>
                  {allLabels.map((label) => (
                    <option key={label.id} value={String(label.id)}>
                      {label.name}
                    </option>
                  ))}
                </NativeSelect>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={bulkLabelApplying || !bulkLabelId || selectedIds.size === 0}
                  onClick={() => void applyBulkLabel('apply')}
                >
                  Apply label
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={bulkLabelApplying || !bulkLabelId || selectedIds.size === 0}
                  onClick={() => void applyBulkLabel('remove')}
                >
                  Remove label
                </Button>
              </div>
            </Label>
          )}
          <Button
            type="button"
            disabled={
              bulkApplying ||
              bulkAllApplying ||
              !bulkEdit ||
              selectedIds.size === 0 ||
              dateRangeInvalid
            }
            onClick={() => void applyBulk()}
          >
            {bulkApplying ? 'Applying…' : 'Apply to selected'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={
              bulkApplying ||
              bulkAllApplying ||
              !bulkEdit ||
              totalCount === 0 ||
              !listIsCurrent ||
              dateRangeInvalid
            }
            onClick={() => void applyBulkToAllMatching()}
            title={
              dateRangeInvalid
                ? 'Fix the date range before applying'
                : !listIsCurrent
                ? 'The list is out of date. Refresh it before applying.'
                : totalCount === 0
                ? 'No transactions match the active filter'
                : `Apply the bulk patch to every transaction matching the current filter (${totalCount})`
            }
          >
            {bulkAllApplying
              ? 'Applying…'
              : `Apply to all ${totalCount} matching`}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setSelectedIds(new Set())}
            disabled={selectedIds.size === 0}
          >
            Clear selection
          </Button>
        </div>
      )}
      {confirmAction.dialog}
      <Card className="mb-0">
        <SectionHeader
          title="Ledger"
          description={<>Showing {pageCount} row{pageCount === 1 ? '' : 's'} on this page out of{' '}{totalCount} matching the current filters.</>}
          actions={
            <>
              <Badge variant="count">
                {loading ? 'Refreshing' : 'Up to date'}
              </Badge>
              <Badge variant="count">Page {page}/{totalPages}</Badge>
            </>
          }
        />
        <Table maxHeight="72vh" className="transactionsTable">
            <TableHeader>
              <TableRow>
                <TableHead className="narrowCol">
                  <input
                    type="checkbox"
                    aria-label="Select all on this page"
                    checked={
                      sortedRows.length > 0 &&
                      sortedRows.every((t) => selectedIds.has(t.id))
                    }
                    ref={(el) => {
                      if (el) {
                        const some =
                          sortedRows.some((t) => selectedIds.has(t.id)) &&
                          !sortedRows.every((t) => selectedIds.has(t.id))
                        el.indeterminate = some
                      }
                    }}
                    onChange={() => selectAllOnPage()}
                  />
                </TableHead>
                <TableHead>Date</TableHead>
                <TableHead>Merchant</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Category</TableHead>
                <TableHead>Business</TableHead>
                <TableHead>Split / share</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="transactionsActionsCol">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && sortedRows.length === 0 ? (
                Array.from({ length: 6 }).map((_, i) => (
                  <SkeletonRow key={`txn-skeleton-${i}`} cols={9} />
                ))
              ) : !sortedRows.length ? (
                <TableRow>
                  <TableCell colSpan={9} className="whitespace-normal align-top px-4 py-5">
                    {activeFilters.length > 0 ? (
                      <EmptyState
                        title="No transactions match this filter"
                        description="Try widening your filters or removing the most specific ones."
                        actions={
                          <Button type="button" variant="outline" size="sm" onClick={() => applyFilters({})}>
                            Clear filters
                          </Button>
                        }
                      />
                    ) : statusFilter === 'pending' ? (
                      <EmptyState
                        title="No pending transactions"
                        description="Everything in this view has been reviewed."
                      />
                    ) : (
                      <EmptyState
                        title="No transactions yet"
                        description="Import a card CSV, OFX export, or PDF statement to start tracking your spending."
                        actions={
                          <Link to="/import">
                            <Button size="sm">Import a statement</Button>
                          </Link>
                        }
                      />
                    )}
                  </TableCell>
                </TableRow>
              ) : (
                sortedRows.map((t) => (
                <TransactionRow
                  key={t.id}
                  t={t}
                  pathById={pathById}
                  categoryOptions={categoryLabels}
                  contacts={contacts}
                  selected={selectedIds.has(t.id)}
                  onToggleSelected={() => toggleSelected(t.id)}
                  onSave={saveRow}
                  onCreateContact={createContact}
                    aiEnabled={aiEnabled}
                    onAttachReceipt={(id) => {
                      setAttachForTxnId(id)
                      receiptFileRef.current?.click()
                    }}
                    onViewItems={(id) => void openItemsDrawer(id)}
                    onError={(msg) => setErr(msg)}
                    onOpenSignals={(id) => setSignalsDialogTxnId(id)}
                    onOpenRevisions={(id) => setRevisionsDialogTxnId(id)}
                    availableLabels={allLabels}
                    onLabelsMutated={() => void refreshLabels()}
                    hasMultiwaySplit={multiwayTxnIds.has(t.id)}
                    onSplitMultiway={async (body) => {
                      await splitTransaction(t.id, body)
                      setMultiwayTxnIds((prev) => new Set([...prev, t.id]))
                      await load()
                    }}
                    onClearMultiwaySplit={async () => {
                      await unsplitTransaction(t.id)
                      setMultiwayTxnIds((prev) => {
                        const next = new Set(prev)
                        next.delete(t.id)
                        return next
                      })
                      await load()
                    }}
                  />
                ))
              )}
            </TableBody>
          </Table>
        <div className="mb-0 mt-4 justify-center flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="secondary"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            Prev
          </Button>
          <span>
            Page {page} / {totalPages}
          </span>
          <Button
            type="button"
            variant="secondary"
            disabled={!res || page * res.pageSize >= res.total}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </div>
      </Card>
      <ReceiptItemsDrawer
        open={itemsDrawer != null}
        onClose={() => setItemsDrawer(null)}
        receipts={itemsDrawer?.receipts ?? []}
        categoryHints={categoryLabels}
        onExtract={onExtractReceipt}
      />
      <EnrichmentSignalsDialog
        transactionId={signalsDialogTxnId}
        transactionSummary={
          signalsDialogTxnId == null
            ? null
            : (() => {
                const row = sortedRows.find((r) => r.id === signalsDialogTxnId)
                if (!row) return null
                return {
                  merchantRaw: row.merchantRaw,
                  merchantClean: row.merchantClean,
                  merchantCanonical: row.merchantCanonical,
                  autoSource: row.autoSource,
                  autoConfidence: row.autoConfidence,
                  autoCategory: row.autoCategory,
                  txnType: row.txnType,
                  reviewFlag: row.reviewFlag,
                  isRecurring: row.isRecurring,
                }
              })()
        }
        onClose={() => setSignalsDialogTxnId(null)}
        onReenriched={(updated) => {
          setRes((prev) =>
            prev
              ? {
                  ...prev,
                  data: prev.data.map((r) =>
                    r.id === updated.id ? ({ ...r, ...updated } as Transaction) : r,
                  ),
                }
              : prev,
          )
        }}
      />
      <TransactionRevisionsDialog
        transactionId={revisionsDialogTxnId}
        onClose={() => setRevisionsDialogTxnId(null)}
        onRestored={(updated) => {
          setRes((prev) =>
            prev
              ? {
                  ...prev,
                  data: prev.data.map((r) =>
                    r.id === updated.id ? ({ ...r, ...updated } as Transaction) : r,
                  ),
                }
              : prev,
          )
        }}
      />
    </div>
  )
}

/** The editable fields of a row, in the form its inputs hold them. */
type RowDraft = {
  cat: string
  biz: string
  taxOverride: TaxTreatment | ''
  split: string
  pctMe: string
  pctPartner: string
  visibility: 'private' | 'shared'
  ownershipType: 'me' | 'partner' | 'shared' | 'contact'
  ownershipContactId: string
  counterpartyContactId: number | null
}

function rowDraft(t: Transaction, categoryPath: string): RowDraft {
  return {
    cat: categoryPath,
    biz: t.businessOverride == null ? '' : t.businessOverride ? 'true' : 'false',
    taxOverride: t.taxTreatmentOverride ?? '',
    split: t.splitOverride ?? '',
    pctMe: pctOverrideToInput(t.pctMeOverride),
    pctPartner: pctOverrideToInput(t.pctPartnerOverride),
    visibility: t.visibility ?? 'private',
    ownershipType: t.ownershipType ?? 'me',
    ownershipContactId: t.ownershipContactId != null ? String(t.ownershipContactId) : '',
    counterpartyContactId: t.counterpartyContactId ?? null,
  }
}

function TransactionRow({
  t,
  pathById,
  categoryOptions,
  contacts,
  selected,
  onToggleSelected,
  onSave,
  onCreateContact,
  aiEnabled,
  onAttachReceipt,
  onViewItems,
  onError,
  onOpenSignals,
  onOpenRevisions,
  availableLabels,
  onLabelsMutated,
  hasMultiwaySplit,
  onSplitMultiway,
  onClearMultiwaySplit,
}: {
  t: Transaction
  pathById: Map<number, string>
  categoryOptions: string[]
  contacts: Contact[]
  selected: boolean
  onToggleSelected: () => void
  onSave: (id: number, patch: Record<string, unknown>) => Promise<void>
  onCreateContact: (name: string) => Promise<Contact>
  aiEnabled: boolean
  onAttachReceipt: (transactionId: number) => void
  onViewItems: (transactionId: number) => void
  onError: (message: string) => void
  onOpenSignals: (id: number) => void
  onOpenRevisions: (id: number) => void
  availableLabels: import('../types/api').Label[]
  onLabelsMutated: () => void
  hasMultiwaySplit: boolean
  onSplitMultiway: (body: import('@cashflow/shared').SplitTransactionRequest) => Promise<void>
  onClearMultiwaySplit: () => Promise<void>
}) {
  const [rowLabels, setRowLabels] = useState<TransactionLabelRef[]>(t.labels ?? [])
  const [aiRowBusy, setAiRowBusy] = useState(false)
  const [aiSuggestion, setAiSuggestion] = useState<AiSuggestion | null>(null)
  const [aiSuggestionId, setAiSuggestionId] = useState<number | null>(null)
  // Derive the category baseline from the full path (id-keyed), falling back to
  // the bare categoryOverride string when the tree hasn't loaded yet.
  const catBaseline = useMemo(
    () =>
      pathById.get(t.categoryOverrideId ?? t.finalCategoryId ?? -1) ??
      (t.categoryOverride ?? ''),
    [pathById, t.categoryOverrideId, t.finalCategoryId, t.categoryOverride],
  )
  // Every load of the list replaces every row object. Comparing the saved values
  // by content keeps this row's unsaved edits when only another row changed.
  const savedKey = JSON.stringify(rowDraft(t, catBaseline))
  const saved = useMemo(() => JSON.parse(savedKey) as RowDraft, [savedKey])
  const [saveCount, setSaveCount] = useState(0)
  const [cat, setCat] = useState(saved.cat)
  const [biz, setBiz] = useState(saved.biz)
  const [taxOverride, setTaxOverride] = useState(saved.taxOverride)
  const [split, setSplit] = useState(saved.split)
  const [pctMe, setPctMe] = useState(saved.pctMe)
  const [pctPartner, setPctPartner] = useState(saved.pctPartner)
  const [visibility, setVisibility] = useState(saved.visibility)
  const [ownershipType, setOwnershipType] = useState(saved.ownershipType)
  const [ownershipContactId, setOwnershipContactId] = useState(saved.ownershipContactId)
  const [counterpartyContactId, setCounterpartyContactId] = useState(saved.counterpartyContactId)
  const [status, setStatus] = useState<TransactionStatus>(t.status)
  const [reimburseOpen, setReimburseOpen] = useState(false)
  const rowConfirmAction = useConfirm()
  const rowToast = useToast()
  // Inputs are percent (0–100); the API stores 0–1 fractions.
  const parsedPctMe = pctMe.trim() === '' ? null : Number(pctMe) / 100
  const parsedPctPartner =
    pctPartner.trim() === '' ? null : Number(pctPartner) / 100
  const hasInvalidShareOverride =
    isShareInputInvalid(pctMe, parsedPctMe) ||
    isShareInputInvalid(pctPartner, parsedPctPartner)
  const isDirty =
    cat !== saved.cat ||
    biz !== saved.biz ||
    taxOverride !== saved.taxOverride ||
    split !== saved.split ||
    pctMe !== saved.pctMe ||
    pctPartner !== saved.pctPartner ||
    visibility !== saved.visibility ||
    ownershipType !== saved.ownershipType ||
    ownershipContactId !== saved.ownershipContactId ||
    counterpartyContactId !== saved.counterpartyContactId

  const resetDraft = useCallback(() => {
    setCat(saved.cat)
    setBiz(saved.biz)
    setTaxOverride(saved.taxOverride)
    setSplit(saved.split)
    setPctMe(saved.pctMe)
    setPctPartner(saved.pctPartner)
    setVisibility(saved.visibility)
    setOwnershipType(saved.ownershipType)
    setOwnershipContactId(saved.ownershipContactId)
    setCounterpartyContactId(saved.counterpartyContactId)
    setAiSuggestion(null)
    setAiSuggestionId(null)
  }, [saved])

  // `saveCount` also resets after this row's own save, which may leave the saved
  // values as they were, e.g. "40.0" typed over a stored 40.
  useEffect(() => {
    resetDraft()
  }, [resetDraft, saveCount])

  // Status and labels are written as soon as they change, so they are never a
  // draft and always follow the server.
  useEffect(() => {
    setStatus(t.status)
    setRowLabels(t.labels ?? [])
  }, [t])

  function reportFailure(title: string, e: unknown) {
    rowToast.showToast({ title, variant: 'destructive' })
    onError(e instanceof Error ? e.message : title)
  }

  async function saveDraft() {
    // Only resolve + send categoryOverrideId when the category input actually
    // changed from its server-side baseline, so an unrelated field edit never
    // re-tags the row.
    const catPatch = categoryFieldChanged(cat, saved.cat) ? await resolveCategoryPatch(cat) : {}
    await onSave(t.id, {
      ...catPatch,
      businessOverride: biz === '' ? null : biz === 'true',
      taxTreatmentOverride: taxOverride === '' ? null : taxOverride,
      splitOverride: split || null,
      pctMeOverride: parsedPctMe,
      pctPartnerOverride: parsedPctPartner,
      visibility,
      ownershipType,
      ownershipContactId: ownershipType === 'contact' ? Number(ownershipContactId) : null,
      counterpartyContactId,
      reviewFlag: false,
      aiSuggestionId,
    })
    setSaveCount((n) => n + 1)
  }

  async function changeStatus(next: TransactionStatus) {
    if (next === status) return
    if (next === 'cleared') {
      const ok = await rowConfirmAction({
        title: 'Mark as cleared?',
        description: 'Cleared usually comes from statement reconciliation. Continue?',
        confirmLabel: 'Mark cleared',
        cancelLabel: 'Cancel',
      })
      if (!ok) return
    }
    const previous = status
    setStatus(next)
    try {
      await onSave(t.id, { status: next })
      rowToast.showToast({
        title: `Status updated to ${next[0].toUpperCase()}${next.slice(1)}`,
        variant: 'success',
      })
    } catch (e) {
      setStatus(previous)
      reportFailure("Couldn't update status. Try again.", e)
    }
  }

  return (
    <TableRow>
      <TableCell className="narrowCol">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          aria-label={`Select transaction ${t.id}`}
        />
      </TableCell>
      <TableCell>{t.date}</TableCell>
      <TableCell title={t.merchantRaw}>
        <TxnMerchantCell>
          <TxnMerchantName>{t.merchantClean}</TxnMerchantName>
          <TxnMerchantMeta>
            {t.account?.shortCode ?? t.account?.name ?? 'Account'} · {t.importBatch}
          </TxnMerchantMeta>
          {(t.counterpartyContactId != null || t.counterpartyRaw) && (
            <span className="txnCounterparty text-xs text-muted-foreground">
              {Number(t.amount) >= 0 ? 'from ' : 'to '}
              {(() => {
                if (t.counterpartyContactId != null) {
                  const c = contacts.find((x) => x.id === t.counterpartyContactId)
                  return c ? c.name : `contact #${t.counterpartyContactId}`
                }
                return t.counterpartyRaw
              })()}
            </span>
          )}
          <CounterpartyCell
            value={counterpartyContactId}
            contacts={contacts}
            onChange={setCounterpartyContactId}
            onCreateContact={onCreateContact}
            onError={onError}
            txnId={t.id}
          />
          {t.txnType === 'refund' && (
            <RefundBadge
              transactionId={t.id}
              linkedTransactionId={t.linkedTransactionId}
              currency={t.currency}
            />
          )}
          <LabelChipPicker
            transactionId={t.id}
            value={rowLabels}
            availableLabels={availableLabels}
            onChange={setRowLabels}
            onLabelsMutated={onLabelsMutated}
          />
        </TxnMerchantCell>
      </TableCell>
      <TableCell>
        <div className="txnAmountCell">
          <span
            className={
              Number(t.amount) < 0
                ? 'txnAmount txnAmount--expense'
                : 'txnAmount txnAmount--credit'
            }
          >
            {formatMoney(Number(t.amount), t.currency)}
          </span>
          <span className="txnAmountMeta">{t.currency}</span>
        </div>
      </TableCell>
      <TableCell>
        <span className="inline-flex items-center gap-1.5">
          <CategoryIcon name={t.finalCategory} />
          <CategoryCloudPicker
            className="txnCategoryCell"
            inputClassName="txnCategoryInput"
            cloudClassName="txnCategoryPickerCloud"
            itemClassName="txnCategoryPickerItem"
            value={cat}
            onChange={setCat}
            options={categoryOptions}
            placeholder={t.finalCategory ?? ''}
          />
        </span>
      </TableCell>
      <TableCell>
        <NativeSelect
          value={biz}
          onChange={(e) => setBiz(e.target.value)}
        >
          <option value="">(auto)</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </NativeSelect>
        <TaxTreatmentSelect
          aria-label={`Tax treatment override for transaction ${t.id}`}
          value={taxOverride || null}
          options={TAX_TREATMENTS.filter((tt) => tt !== 'none')}
          emptyLabel="Use category default"
          onChange={(t) => setTaxOverride(t ?? '')}
        />
      </TableCell>
      <TableCell>
        <div className="txnSplitCell">
          <NativeSelect value={split} onChange={(e) => setSplit(e.target.value)}>
            <option value="">(auto)</option>
            <option value="me">me</option>
            <option value="partner">partner</option>
            <option value="shared">shared</option>
            <option value="multiway">multiway</option>
          </NativeSelect>
          {hasMultiwaySplit && split !== 'multiway' && (
            <Badge variant="secondary" className="text-xs">multiway</Badge>
          )}
          {split === 'multiway' ? (
            <MultiwaySplitEditor
              amountAbs={Math.abs(Number(t.amount))}
              contacts={contacts}
              onApply={(body) =>
                void onSplitMultiway(body).catch((e) =>
                  reportFailure("Couldn't save the split. Try again.", e),
                )
              }
              onClear={() =>
                void onClearMultiwaySplit().catch((e) =>
                  reportFailure("Couldn't clear the split. Try again.", e),
                )
              }
            />
          ) : (
          <div className="txnSplitPercents">
            <Input
              value={pctMe}
              onChange={(e) => setPctMe(e.target.value)}
              aria-invalid={hasInvalidShareOverride && pctMe.trim() !== ''}
              className="txnPercentInput"
              placeholder="me"
              aria-label={`My share override for transaction ${t.id}`}
            />
            <Input
              value={pctPartner}
              onChange={(e) => setPctPartner(e.target.value)}
              aria-invalid={hasInvalidShareOverride && pctPartner.trim() !== ''}
              className="txnPercentInput"
              placeholder="ptn"
              aria-label={`Partner share override for transaction ${t.id}`}
            />
          </div>
          )}
          <NativeSelect
            value={ownershipType}
            onChange={(e) => {
              const value = e.target.value as 'me' | 'partner' | 'shared' | 'contact'
              setOwnershipType(value)
              if (value !== 'contact') setOwnershipContactId('')
            }}
            aria-label={`Ownership for transaction ${t.id}`}
          >
            <option value="me">owned by me</option>
            <option value="partner">owned by partner</option>
            <option value="shared">shared</option>
            <option value="contact">contact</option>
          </NativeSelect>
          {ownershipType === 'contact' && (
            <NativeSelect
              value={ownershipContactId}
              onChange={(e) => setOwnershipContactId(e.target.value)}
              aria-label={`Contact owner for transaction ${t.id}`}
            >
              <option value="">Pick contact</option>
              {contacts.map((contact) => (
                <option key={contact.id} value={contact.id}>
                  {contact.name}
                </option>
              ))}
            </NativeSelect>
          )}
          <NativeSelect
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as 'private' | 'shared')}
            aria-label={`Visibility for transaction ${t.id}`}
          >
            <option value="private">private</option>
            <option value="shared">shared</option>
          </NativeSelect>
        </div>
      </TableCell>
      <TableCell>
        <div className="txnStatusCell">
          {status === 'pending' ? (
            <Badge
              variant="secondary"
              className="rounded-full bg-warning-bg text-warning-foreground"
              title="Authorized but not yet posted by your bank."
            >
              Pending
            </Badge>
          ) : status === 'cleared' ? (
            <Badge
              variant="secondary"
              className="rounded-full bg-info-bg text-info-foreground"
              title="Reconciled against your statement."
            >
              Cleared
            </Badge>
          ) : null}
          <NativeSelect
            size="sm"
            value={status}
            aria-label={`Status for ${t.merchantClean}`}
            onChange={(e) => void changeStatus(e.target.value as TransactionStatus)}
          >
            <option value="pending">Pending</option>
            <option value="posted">Posted</option>
            <option value="cleared">Cleared</option>
          </NativeSelect>
          <Badge
            variant="count"
            className={t.reviewFlag ? 'border-warning bg-warning-bg text-warning-foreground' : undefined}
          >
            {t.reviewFlag
              ? t.autoCategory
                ? 'Auto categorized'
                : 'Needs review'
              : 'Reviewed'}
          </Badge>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="txnReceiptAction"
            onClick={() => onAttachReceipt(t.id)}
            title="Attach receipt image"
          >
            <span className="txnReceiptCount">{t.receiptCount ?? 0}</span>
            <span>{(t.receiptCount ?? 0) > 0 ? 'Add receipt' : 'Attach receipt'}</span>
          </Button>
          {(t.receiptCount ?? 0) > 0 && (
            <Button
              type="button"
              variant="ghost"
              className="txnReceiptAction"
              onClick={() => onViewItems(t.id)}
              title="View receipt items"
            >
              View items
            </Button>
          )}
          {t.receiptWarnings?.length ? (
            <Badge variant="count" className="border-warning bg-warning-bg text-warning-foreground" title={t.receiptWarnings.join(', ')}>
              Receipt check
            </Badge>
          ) : null}
          {rowConfirmAction.dialog}
        </div>
      </TableCell>
      <TableCell className="transactionsActionsCol">
        <div className="txnActionGroup">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenSignals(t.id)}
            title="Show enrichment signals for this transaction"
          >
            Why?
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenRevisions(t.id)}
            title="Show edit history for this transaction"
          >
            History
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReimburseOpen(true)}
            title="Track this as money you expect to be reimbursed"
          >
            Reimburse
          </Button>
          {aiEnabled ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={aiRowBusy}
              onClick={async () => {
                setAiRowBusy(true)
                try {
                  const out = await postJson<{
                    suggestion: AiSuggestion
                    suggestionId: number
                  }>(`/api/transactions/${t.id}/ai-suggest`)
                  const s = out.suggestion
                  setAiSuggestion(s)
                  setAiSuggestionId(out.suggestionId)
                  if (s.category) setCat(s.category)
                  if (s.business !== null && s.business !== undefined) {
                    setBiz(s.business ? 'true' : 'false')
                  }
                  if (s.splitType) setSplit(s.splitType)
                  if (s.pctMe != null) setPctMe(pctOverrideToInput(s.pctMe))
                  if (s.pctPartner != null)
                    setPctPartner(pctOverrideToInput(s.pctPartner))
                } catch (e) {
                  onError(e instanceof Error ? e.message : 'AI suggestion failed')
                } finally {
                  setAiRowBusy(false)
                }
              }}
            >
              {aiRowBusy ? '…' : 'AI'}
            </Button>
          ) : null}
          {aiSuggestion ? (
            <div className="txnAiInsight" role="status">
              <strong>AI suggestion</strong>
              <span>{formatAiSuggestion(aiSuggestion)}</span>
              <span className="text-sm leading-6 text-muted-foreground">
                Confidence: {aiSuggestion.confidence ?? 'medium'}
                {aiSuggestion.needsReview ? ' · needs review' : ''}
              </span>
              {aiSuggestion.evidence?.length ? (
                <span className="text-sm leading-6 text-muted-foreground">Evidence: {aiSuggestion.evidence.join(', ')}</span>
              ) : null}
              {aiSuggestion.rationale ? (
                <span className="text-sm leading-6 text-muted-foreground">{aiSuggestion.rationale}</span>
              ) : null}
            </div>
          ) : null}
          {isDirty ? (
            <Button type="button" variant="secondary" size="sm" className="txnResetButton" onClick={resetDraft}>
              Revert
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            className="txnSaveButton"
            disabled={!isDirty && !t.reviewFlag}
            onClick={() => {
              if (hasInvalidShareOverride) {
                onError('Share overrides must be percentages between 0 and 100.')
                return
              }
              if (ownershipType === 'contact' && !ownershipContactId) {
                onError('Pick a contact for contact-owned transactions.')
                return
              }
              void saveDraft().catch((e) =>
                reportFailure("Couldn't save the transaction. Try again.", e),
              )
            }}
          >
            {!isDirty && t.reviewFlag ? 'Mark reviewed' : isDirty ? 'Save' : 'Saved'}
          </Button>
        </div>
        {reimburseOpen && (
          <MarkReimbursableDialog
            txn={t}
            contacts={contacts}
            onClose={() => setReimburseOpen(false)}
            onError={onError}
            onSaved={() => {
              setReimburseOpen(false)
              rowToast.showToast({
                title: 'Marked reimbursable',
                variant: 'success',
              })
            }}
          />
        )}
      </TableCell>
    </TableRow>
  )
}

/**
 * Quick "Mark reimbursable" dialog (issue #216) — creates a reimbursement
 * claim for this transaction via POST /api/transactions/:id/reimbursable.
 * Party is a Contact (dropdown) or free text; amount defaults to the
 * transaction's absolute amount.
 *
 * #374: when the source transaction already carries a
 * `counterpartyContactId` (a #372-linked Contact from statement import), the
 * dropdown is pre-filled with that contact — the most-common case is now
 * one keystroke away. When the txn has `counterpartyRaw` only (no Contact),
 * a single "Promote {name} and create" button hits
 * POST /api/transactions/:id/reimbursable/promote-counterparty to create the
 * Contact, link the txn, and create the claim in one round-trip.
 */
function MarkReimbursableDialog({
  txn,
  contacts,
  onClose,
  onError,
  onSaved,
}: {
  txn: Transaction
  contacts: Contact[]
  onClose: () => void
  onError: (message: string) => void
  onSaved: () => void
}) {
  // Pre-fill from counterpartyContactId (#374 AC#1). Falls back to the
  // legacy ownership-contact heuristic so an empty counterparty doesn't lose
  // the existing behaviour for transactions imported before #372 landed.
  const counterpartyPrefill = useMemo(() => {
    if (txn.counterpartyContactId == null) return ''
    const found = contacts.find((c) => c.id === txn.counterpartyContactId)
    return found ? String(found.id) : ''
  }, [txn.counterpartyContactId, contacts])
  const [contactId, setContactId] = useState<string>(counterpartyPrefill)
  const [partyName, setPartyName] = useState<string>('')
  const [amount, setAmount] = useState<string>(
    String(Math.abs(Number(txn.amount) || 0)),
  )
  const [dueDate, setDueDate] = useState<string>('')
  const [notes, setNotes] = useState<string>('')
  const [saving, setSaving] = useState(false)

  // #374 AC#2: enable Promote-and-use only when the txn has raw counterparty
  // text but no Contact link yet. (If a Contact is already linked, the
  // pre-fill above handles it.)
  const canPromote =
    txn.counterpartyContactId == null &&
    Boolean(txn.counterpartyRaw && txn.counterpartyRaw.trim() !== '')
  const promoteName = (txn.counterpartyRaw ?? '').trim()

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!contactId && partyName.trim() === '') {
      onError('Pick a contact or enter who owes you.')
      return
    }
    setSaving(true)
    try {
      const body: Record<string, unknown> = {}
      if (contactId) body.contactId = Number(contactId)
      else body.partyName = partyName.trim()
      if (amount.trim() !== '') body.amount = amount.trim()
      if (dueDate) body.dueDate = dueDate
      if (notes.trim() !== '') body.notes = notes.trim()
      await postJson(`/api/transactions/${txn.id}/reimbursable`, body)
      onSaved()
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not mark reimbursable.')
      setSaving(false)
    }
  }

  async function promoteAndUse() {
    if (!canPromote) return
    setSaving(true)
    try {
      const body: Record<string, unknown> = {}
      if (amount.trim() !== '') body.amount = amount.trim()
      if (dueDate) body.dueDate = dueDate
      if (notes.trim() !== '') body.notes = notes.trim()
      await postJson(
        `/api/transactions/${txn.id}/reimbursable/promote-counterparty`,
        body,
      )
      onSaved()
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not promote and create.')
      setSaving(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Mark transaction reimbursable"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <Card className="w-full max-w-md p-5">
        <h2 className="mb-1 text-lg font-semibold">Mark reimbursable</h2>
        <p className="mb-4 text-sm leading-6 text-muted-foreground">
          {txn.merchantClean} · {txn.date}
        </p>
        {canPromote && (
          // #374 AC#2 — one-click "Promote and use". Surfaced above the form
          // so the common case is a single button click; the manual flow
          // below still works for free-text or a different contact.
          <div className="mb-4 rounded-md border border-dashed border-border bg-muted/40 p-3 text-sm">
            <p className="mb-2 text-sm leading-6 text-muted-foreground">
              Statement counterparty:{' '}
              <strong className="text-foreground">{promoteName}</strong>
            </p>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={saving}
              onClick={() => void promoteAndUse()}
              title="Create a Contact from this statement counterparty and use it"
            >
              {saving ? 'Working…' : `Promote "${promoteName}" and create claim`}
            </Button>
          </div>
        )}
        <form onSubmit={submit} className="flex flex-col gap-3">
          {contacts.length > 0 && (
            <label className="flex flex-col gap-1 text-sm">
              <span>Who owes you? (contact)</span>
              <NativeSelect
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">— free text below —</option>
                {contacts.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          {!contactId && (
            <label className="flex flex-col gap-1 text-sm">
              <span>Or type a name</span>
              <Input
                value={partyName}
                onChange={(e) => setPartyName(e.target.value)}
                placeholder="e.g. Acme Corp, Mom, BlueCross"
                maxLength={160}
              />
            </label>
          )}
          <label className="flex flex-col gap-1 text-sm">
            <span>Amount expected ({txn.currency})</span>
            <Input
              type="number"
              step="0.01"
              min="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>Due date (optional)</span>
            <Input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span>Notes (optional)</span>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className="rounded-md border border-input bg-background/70 px-3 py-1 text-sm"
              maxLength={4000}
            />
          </label>
          <div className="mt-2 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Mark reimbursable'}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  )
}
