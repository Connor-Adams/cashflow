import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { SortableTableHead } from '@/components/table/SortableTableHead'
import { useUrlSort, type SortDir } from '../hooks/useUrlSort'
import { Link } from 'react-router-dom'
import {
  Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis, } from 'recharts'
import { Button, Icon } from '@connor-adams/designsystem'
import { Card } from '@connor-adams/designsystem'
import { EmptyTableRow } from '@/lib/ds-extras'
import { PageHeader } from '@/components/ui/page-header'
import { SecurityLogo } from '@/components/ui/security-logo'
import { Sparkline } from '@connor-adams/designsystem'
import { MetricStat } from '@/components/ui/metric-stat'
import { PctDeltaCell } from '@/components/ui/pct-delta-cell'
import { StatCard } from '@connor-adams/designsystem'
import { Skeleton } from '@connor-adams/designsystem'
import { SkeletonRow } from '@/lib/ds-extras'
import { TableCard, type TableColumn } from '@/components/ui/table-card'
import {
  TableBody, TableCell, TableHead, TableHeader, TableRow } from '@connor-adams/designsystem'
import { SectionHeader } from '@/components/ui/section-header'
import { Tabs, type TabItem } from '@connor-adams/designsystem'
import { AllocationDonut } from '@/components/ui/allocation-donut'
import { AccountTypePanel } from './portfolio-account-type/AccountTypePanel'
import { ForwardIncomePanel } from './portfolio-forward-income/ForwardIncomePanel'
import { DividendsTab } from '../components/portfolio/DividendsTab'
import { PerformancePanel } from './portfolio-performance/PerformancePanel'
import { getJson, postJson } from '../lib/api'
import { formatMoney } from '../lib/formatMoney'
import { safePct } from '../lib/num'
import type {
  BySecurityRow,
  HoldingSnapshot,
  PortfolioAllocation,
  PortfolioBySecurity,
  PortfolioIncome,
  PortfolioRealized,
  PortfolioSparklinePoint,
  PortfolioSparklines,
  PortfolioSummary,
} from '../types/api'

const STALE_QUOTE_THRESHOLD_MS = 60 * 60 * 1000 // 1 hour
const CHART_COLORS = [
  'var(--chart-line-1)',
  'var(--chart-line-2)',
  'var(--chart-line-3)',
  'var(--chart-line-4)',
  'var(--chart-line-5)',
  'var(--chart-line-6)',
]

function colorFor(index: number): string {
  return CHART_COLORS[index % CHART_COLORS.length]
}

// Adapter: DS Sparkline takes a plain number[]; our API returns {date, close}[].
function sparklineValues(points: PortfolioSparklinePoint[] | undefined): number[] {
  return (points ?? []).map((p) => p.close)
}

function formatRelativeTime(from: number, now: number): string {
  const diffMs = Math.max(0, now - from)
  const minutes = Math.floor(diffMs / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

type RefreshResult = {
  provider: string
  results: Array<{
    symbol: string
    status: string
    price?: number
    fetchedAt?: string
    error?: string
  }>
}

type TabKey = 'holdings' | 'performance' | 'by-security' | 'allocation' | 'by-account-type' | 'income' | 'dividends' | 'forward-income' | 'realized'

const TAB_ITEMS: TabItem[] = [
  { value: 'holdings', label: 'Holdings' },
  { value: 'performance', label: 'Performance' },
  { value: 'by-security', label: 'By security' },
  { value: 'allocation', label: 'Allocation' },
  { value: 'by-account-type', label: 'By account type' },
  { value: 'income', label: 'Income' },
  { value: 'dividends', label: 'Dividends' },
  { value: 'forward-income', label: 'Forward income' },
  { value: 'realized', label: 'Realized P&L' },
]

const ALLOC_SORT_FIELDS = ['symbol', 'marketValue', 'pctOfPortfolio'] as const

export function PortfolioPage() {
  const [summary, setSummary] = useState<PortfolioSummary | null>(null)
  const [allocation, setAllocation] = useState<PortfolioAllocation | null>(null)
  const [bySec, setBySec] = useState<PortfolioBySecurity | null>(null)

  const [err, setErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<TabKey>('holdings')

  const [sparklines, setSparklines] = useState<Map<number, PortfolioSparklinePoint[]>>(new Map())

  const [quotesAsOf, setQuotesAsOf] = useState<number | null>(null)
  const [now, setNow] = useState<number>(() => Date.now())

  const { sort: allocSort, dir: allocDir, toggle: toggleAllocSort } = useUrlSort(ALLOC_SORT_FIELDS)

  const allocSortQs = useMemo(() => {
    if (!allocSort) return ''
    return `?sort=${allocSort}&dir=${allocDir}`
  }, [allocSort, allocDir])

  const load = useCallback(async () => {
    setLoading(true)
    setErr(null)
    try {
      const [summaryRes, allocRes, bySecRes, sparkRes] =
        await Promise.all([
          getJson<PortfolioSummary>('/api/portfolio'),
          getJson<PortfolioAllocation>(`/api/portfolio/allocation${allocSortQs}`),
          getJson<PortfolioBySecurity>('/api/portfolio/by-security'),
          getJson<PortfolioSparklines>('/api/portfolio/sparklines?range=30d'),
        ])
      setSummary(summaryRes)
      setAllocation(allocRes)
      setBySec(bySecRes)
      setSparklines(
        new Map(
          Object.entries(sparkRes.bySecurityId).map(([k, v]) => [Number(k), v]),
        ),
      )
      const fetchedAts = summaryRes.holdings
        .map((h) => h.latestPrice?.fetchedAt)
        .filter((v): v is string => typeof v === 'string')
        .map((v) => Date.parse(v))
        .filter((n) => Number.isFinite(n))
      const latest = fetchedAts.length > 0 ? Math.max(...fetchedAts) : Date.now()
      setQuotesAsOf(latest)
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load portfolio')
    } finally {
      setLoading(false)
    }
  }, [allocSortQs])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60000)
    return () => window.clearInterval(id)
  }, [])

  const freshnessLabel = useMemo(() => {
    if (quotesAsOf == null) return null
    return formatRelativeTime(quotesAsOf, now)
  }, [quotesAsOf, now])

  const isStale =
    quotesAsOf != null && now - quotesAsOf > STALE_QUOTE_THRESHOLD_MS

  async function refreshPrices() {
    setRefreshing(true)
    setErr(null)
    setMessage(null)
    try {
      const out = await postJson<RefreshResult>('/api/portfolio/prices/refresh', {})
      const refreshed = out.results.filter((row) => row.status === 'refreshed').length
      const cached = out.results.filter((row) => row.status === 'cached').length
      const failed = out.results.filter((row) => row.status === 'error').length
      setMessage(
        `Quotes: ${refreshed} refreshed, ${cached} cached${failed ? `, ${failed} failed` : ''}.`,
      )
      await load()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Quote refresh failed')
    } finally {
      setRefreshing(false)
    }
  }

  const accountsById = new Map(
    (summary?.accounts ?? []).map((account) => [account.id, account]),
  )

  return (
    <div className="page">
      <PageHeader
        title="Portfolio"
        description="Investment positions, broker cost basis, market values, allocation, income, and realized gain/loss."
        actions={
          <div className="flex flex-col items-end gap-1">
            <Button type="button" onClick={() => void refreshPrices()} disabled={refreshing}>
              <Icon name="refresh-cw" aria-hidden="true" />
              {refreshing ? 'Refreshing…' : 'Refresh quotes'}
            </Button>
            {freshnessLabel ? (
              <span
                className="text-xs"
                style={{
                  color: isStale ? 'var(--accent-warm)' : 'var(--muted-foreground)',
                }}
              >
                Last refreshed: {freshnessLabel}
              </span>
            ) : null}
          </div>
        }
      />

      {err && <p className="error">{err}</p>}
      {message && (
        <p className={message.includes('not configured') ? 'uploadMsg warn' : 'uploadMsg'}>
          {message}
        </p>
      )}

      <section className="transactionsStats" aria-busy={loading}>
        {loading &&
          Array.from({ length: 4 }).map((_, i) => (
            <Card key={`portfolio-skeleton-${i}`} data-slot="stat-card" className="mb-0">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="mt-2 h-7 w-28" />
              <Skeleton className="mt-2 h-3 w-36" />
            </Card>
          ))}
        {!loading && summary?.unifiedTotal != null && (
          <MetricStat
            key="unified-cad"
            label="Total (CAD)"
            value={formatMoney(summary.unifiedTotal.marketValue, 'CAD')}
            deltaPct={summary.unifiedTotal.todayChangePct ?? undefined}
            hint={`Converted from ${summary.unifiedTotal.ratesUsed.length} ${summary.unifiedTotal.ratesUsed.length === 1 ? 'currency' : 'currencies'} via BoC daily rates`}
          />
        )}
        {!loading &&
          (summary?.totalsByCurrency ?? []).map((total) => (
            <StatCard
              key={total.currency}
              label={total.currency}
              value={formatMoney(total.marketValue, total.currency)}
              hint="Current portfolio value"
            />
          ))}
        {!loading && summary && summary.totalsByCurrency.length === 0 && (
          <StatCard
            label="Holdings"
            value="0"
            hint="Import investment statements to populate this page"
          />
        )}
      </section>

      <div className="my-4">
        <Tabs
          items={TAB_ITEMS}
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as TabKey)}
        />
      </div>

      {activeTab === 'performance' && (
        <div role="tabpanel">
          <PerformancePanel />
        </div>
      )}

      {activeTab === 'holdings' && (
        <div role="tabpanel">
          <HoldingsPanel summary={summary} accountsById={accountsById} sparklines={sparklines} loading={loading} />
        </div>
      )}

      {activeTab === 'by-security' && (
        <div role="tabpanel">
          <BySecurityPanel data={bySec} sparklines={sparklines} />
        </div>
      )}

      {activeTab === 'allocation' && (
        <div role="tabpanel">
          <AllocationPanel data={allocation} sort={allocSort} dir={allocDir} onSort={toggleAllocSort} />
        </div>
      )}

      {activeTab === 'by-account-type' && (
        <div role="tabpanel">
          <AccountTypePanel />
        </div>
      )}

      {activeTab === 'income' && (
        <div role="tabpanel">
          <IncomePanel />
        </div>
      )}

      {activeTab === 'dividends' && (
        <div role="tabpanel">
          <DividendsTab />
        </div>
      )}

      {activeTab === 'forward-income' && (
        <div role="tabpanel">
          <ForwardIncomePanel />
        </div>
      )}

      {activeTab === 'realized' && (
        <div role="tabpanel">
          <RealizedPanel />
        </div>
      )}
    </div>
  )
}

/* ---------------------- Holdings tab ---------------------- */

function HoldingsPanel({
  summary,
  accountsById,
  sparklines,
  loading,
}: {
  summary: PortfolioSummary | null
  accountsById: Map<number, PortfolioSummary['accounts'][number]>
  sparklines: Map<number, PortfolioSparklinePoint[]>
  loading: boolean
}) {
  const holdingColumns: TableColumn<HoldingSnapshot>[] = [
    {
      key: 'accountId',
      header: 'Account',
      sortable: true,
      accessor: (h) =>
        accountsById.get(h.accountId)?.name ?? String(h.accountId),
      render: (h) => accountsById.get(h.accountId)?.name ?? h.accountId,
    },
    {
      key: 'symbol',
      header: 'Symbol',
      sortable: true,
      accessor: (h) => h.security?.symbol ?? '',
      render: (h) =>
        h.security ? (
          <span className="flex items-center gap-2">
            <SecurityLogo
              size="sm"
              symbol={h.security.symbol}
              name={h.security.name}
              assetType={h.security.assetType}
              currency={h.security.currency}
            />
            <Link
              to={`/portfolio/security/${h.security.id}`}
              className="text-foreground underline-offset-2 hover:underline"
            >
              {h.security.symbol}
            </Link>
          </span>
        ) : (
          '—'
        ),
    },
    {
      key: 'name',
      header: 'Name',
      sortable: true,
      accessor: (h) => h.security?.name ?? '',
      render: (h) => h.security?.name ?? '—',
    },
    {
      key: 'quantity',
      header: 'Qty',
      sortable: true,
      align: 'right',
      accessor: (h) => h.quantity,
      render: (h) => h.quantity,
    },
    {
      key: 'price',
      header: 'Price',
      sortable: true,
      align: 'right',
      accessor: (h) => h.latestPrice?.price ?? h.price,
      render: (h) =>
        h.latestPrice
          ? formatMoney(h.latestPrice.price ?? 0, h.latestPrice.currency)
          : h.price != null
            ? formatMoney(h.price, h.currency)
            : '—',
    },
    {
      key: 'marketValue',
      header: 'Market value',
      sortable: true,
      align: 'right',
      accessor: (h) => h.marketValue,
      render: (h) => formatMoney(h.marketValue, h.currency),
    },
    {
      key: 'costBasis',
      header: 'Cost basis',
      sortable: true,
      align: 'right',
      accessor: (h) => h.costBasis,
      render: (h) =>
        h.costBasis != null ? formatMoney(h.costBasis, h.currency) : '—',
    },
    {
      key: 'unrealizedGainLoss',
      header: 'Unrealized',
      sortable: true,
      align: 'right',
      accessor: (h) => h.unrealizedGainLoss,
      render: (h) =>
        h.unrealizedGainLoss != null
          ? formatMoney(h.unrealizedGainLoss, h.currency)
          : '—',
    },
    {
      key: 'todayChangePct',
      header: 'Today',
      sortable: true,
      align: 'center',
      accessor: (h) => h.todayChangePct,
      render: (h) => <PctDeltaCell value={h.todayChangePct} />,
    },
    {
      key: 'thirtyDayReturnPct',
      header: '30d Δ',
      sortable: true,
      align: 'center',
      accessor: (h) => h.thirtyDayReturnPct,
      render: (h) => <PctDeltaCell value={h.thirtyDayReturnPct} />,
    },
    {
      key: 'weightPct',
      header: 'Weight',
      sortable: true,
      align: 'right',
      accessor: (h) => h.weightPct,
      render: (h) => (h.weightPct != null ? `${h.weightPct.toFixed(1)}%` : '—'),
    },
    {
      key: 'yieldOnCostPct',
      header: 'Yield',
      sortable: true,
      align: 'right',
      accessor: (h) => h.yieldOnCostPct,
      render: (h) =>
        h.yieldOnCostPct != null ? `${h.yieldOnCostPct.toFixed(2)}%` : '—',
    },
    {
      key: 'sparkline',
      header: '30d',
      sortable: false,
      align: 'center',
      render: (h) =>
        h.security ? (
          <Sparkline
            data={sparklineValues(sparklines.get(h.security.id))}
            width={80}
            height={24}
            area={false}
            dot={false}
          />
        ) : null,
    },
    {
      key: 'statementDate',
      header: 'As of',
      sortable: true,
      accessor: (h) => h.statementDate,
      render: (h) => h.statementDate,
    },
  ]

  return (
    <>
      {loading ? (
        <TableCard
          title="Holdings"
          description="Latest imported position per account and security. Click a symbol for the per-security drill."
        >
          <TableHeader>
            <TableRow>
              {holdingColumns.map((column) => (
                <TableHead key={column.key}>{column.header}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {Array.from({ length: 6 }).map((_, i) => (
              <SkeletonRow key={`portfolio-skeleton-${i}`} cols={holdingColumns.length} />
            ))}
          </TableBody>
        </TableCard>
      ) : (
        <TableCard
          title="Holdings"
          description="Latest imported position per account and security. Click a symbol for the per-security drill."
          columns={holdingColumns}
          rows={summary?.holdings ?? []}
          defaultSort={{ key: 'marketValue', dir: 'desc' }}
          getRowKey={(h) => h.id}
          empty="No holdings imported yet."
        />
      )}

      <TableCard
        title="Recent investment activity"
        description="Trades, dividends, fees, transfers, and other imported brokerage rows."
      >
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Account</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Security</TableHead>
            <TableHead>Description</TableHead>
            <TableHead>Qty</TableHead>
            <TableHead>Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(summary?.recentActivities ?? []).map((activity) => (
            <TableRow key={activity.id}>
              <TableCell>{activity.tradeDate}</TableCell>
              <TableCell>
                {accountsById.get(activity.accountId)?.name ?? activity.accountId}
              </TableCell>
              <TableCell>{activity.activityType}</TableCell>
              <TableCell>
                {activity.security ? (
                  <Link
                    to={`/portfolio/security/${activity.security.id}`}
                    className="text-foreground underline-offset-2 hover:underline"
                  >
                    {activity.security.symbol}
                  </Link>
                ) : (
                  '—'
                )}
              </TableCell>
              <TableCell>{activity.description}</TableCell>
              <TableCell>{activity.quantity ?? '—'}</TableCell>
              <TableCell>
                {activity.amount != null
                  ? formatMoney(activity.amount, activity.currency)
                  : '—'}
              </TableCell>
            </TableRow>
          ))}
          {summary && summary.recentActivities.length === 0 && (
            <EmptyTableRow
              colSpan={7}
              title="No investment activity imported yet."
              description="Trades, dividends, fees, and transfers appear here after import."
            />
          )}
        </TableBody>
      </TableCard>
    </>
  )
}

/* ---------------------- By-security tab ---------------------- */

function BySecurityPanel({
  data,
  sparklines,
}: {
  data: PortfolioBySecurity | null
  sparklines: Map<number, PortfolioSparklinePoint[]>
}) {
  const rows = data?.rows ?? []
  const columns: TableColumn<BySecurityRow>[] = [
    {
      key: 'symbol',
      header: 'Symbol',
      sortable: true,
      accessor: (row) => row.symbol,
      render: (row) => (
        <span className="flex items-center gap-2">
          <SecurityLogo
            size="sm"
            symbol={row.symbol}
            name={row.name}
            assetType={row.assetType}
            currency={row.currency}
          />
          <Link
            to={`/portfolio/security/${row.securityId}`}
            className="text-foreground underline-offset-2 hover:underline"
          >
            {row.symbol}
          </Link>
        </span>
      ),
    },
    {
      key: 'name',
      header: 'Name',
      sortable: true,
      accessor: (row) => row.name,
      render: (row) => row.name ?? '—',
    },
    {
      key: 'assetType',
      header: 'Asset type',
      sortable: true,
      accessor: (row) => row.assetType,
      render: (row) => row.assetType ?? '—',
    },
    {
      key: 'totalQuantity',
      header: 'Total qty',
      sortable: true,
      accessor: (row) => row.totalQuantity,
      render: (row) => row.totalQuantity,
    },
    {
      key: 'totalCostBasis',
      header: 'Total cost basis',
      sortable: true,
      accessor: (row) => row.totalCostBasis,
      render: (row) =>
        row.totalCostBasis != null
          ? formatMoney(row.totalCostBasis, row.currency)
          : '—',
    },
    {
      key: 'totalMarketValue',
      header: 'Total market value',
      sortable: true,
      accessor: (row) => row.totalMarketValue,
      render: (row) => formatMoney(row.totalMarketValue, row.currency),
    },
    {
      key: 'unrealizedGainLoss',
      header: 'Unrealized',
      sortable: true,
      accessor: (row) => row.unrealizedGainLoss,
      render: (row) =>
        row.unrealizedGainLoss != null
          ? formatMoney(row.unrealizedGainLoss, row.currency)
          : '—',
    },
    {
      key: 'todayChangePct',
      header: 'Today',
      sortable: true,
      accessor: (row) => row.todayChangePct,
      render: (row) => <PctDeltaCell value={row.todayChangePct} />,
    },
    {
      key: 'thirtyDayReturnPct',
      header: '30d Δ',
      sortable: true,
      accessor: (row) => row.thirtyDayReturnPct,
      render: (row) => <PctDeltaCell value={row.thirtyDayReturnPct} />,
    },
    {
      key: 'weightPct',
      header: 'Weight',
      sortable: true,
      accessor: (row) => row.weightPct,
      render: (row) =>
        row.weightPct != null ? `${row.weightPct.toFixed(1)}%` : '—',
    },
    {
      key: 'totalReturnPct',
      header: 'Total Return',
      sortable: true,
      accessor: (row) => row.totalReturnPct,
      render: (row) => <PctDeltaCell value={row.totalReturnPct} />,
    },
    {
      key: 'accounts',
      header: 'Accounts',
      sortable: true,
      accessor: (row) => row.accountBreakdown.length,
      render: (row) => row.accountBreakdown.length,
    },
    {
      key: 'sparkline',
      header: '30d',
      sortable: false,
      render: (row) => (
        <Sparkline
          data={sparklineValues(sparklines.get(row.securityId))}
          width={80}
          height={24}
          area={false}
          dot={false}
        />
      ),
    },
    {
      key: 'latestQuote',
      header: 'Latest quote',
      sortable: true,
      accessor: (row) => row.latestPrice?.pricedAt ?? null,
      render: (row) =>
        row.latestPrice
          ? `${formatMoney(row.latestPrice.price, row.latestPrice.currency)} · ${row.latestPrice.pricedAt.slice(0, 10)}`
          : '—',
    },
  ]
  return (
    <TableCard
      title="By security"
      description="Cross-account aggregate per ticker — combined quantity, cost basis, and market value across every account."
      columns={columns}
      rows={rows}
      defaultSort={{ key: 'totalMarketValue', dir: 'desc' }}
      getRowKey={(row) => row.securityId}
      empty="No positions yet."
    />
  )
}

/* ---------------------- Allocation tab ---------------------- */

type AllocationPanelProps = {
  data: PortfolioAllocation | null
  sort: string | null
  dir: SortDir
  onSort: (field: string) => void
}

function AllocationPanel({ data, sort, dir, onSort }: AllocationPanelProps) {
  const empty =
    !data ||
    (data.byAssetType.length === 0 &&
      data.bySecurity.length === 0 &&
      data.byAccount.length === 0)

  if (empty) {
    return (
      <Card>
        <p className="muted">
          Allocation is computed from the latest holdings snapshot per account/security.
          Import holdings to see this view.
        </p>
      </Card>
    )
  }

  return (
    <>
      <div className="grid gap-4 lg:grid-cols-3">
        <AllocationDonut
          title="By asset type"
          slices={data!.byAssetType.map((r) => ({
            key: `${r.assetType}|${r.currency}`,
            name: `${r.assetType} (${r.currency})`,
            value: r.marketValue,
            currency: r.currency,
            percentage: r.percentage,
          }))}
        />
        <AllocationDonut
          title="By security"
          slices={data!.bySecurity.slice(0, 10).map((r) => ({
            key: `${r.securityId}|${r.currency}`,
            name: `${r.symbol} (${r.currency})`,
            value: r.marketValue,
            currency: r.currency,
            percentage: r.percentage,
          }))}
        />
        <AllocationDonut
          title="By account"
          slices={data!.byAccount.map((r) => ({
            key: `${r.accountId}|${r.currency}`,
            name: `${r.accountName} (${r.currency})`,
            value: r.marketValue,
            currency: r.currency,
            percentage: r.percentage,
          }))}
        />
      </div>

      <TableCard
        className="mt-4"
        title="Breakdown"
        description="All allocation buckets in numeric form. Percentages are computed per currency."
      >
        <TableHeader>
          <TableRow>
            <TableHead>Group</TableHead>
            <SortableTableHead field="symbol" label="Bucket" currentSort={sort} dir={dir} onSort={onSort} />
            <SortableTableHead field="marketValue" label="Market value" currentSort={sort} dir={dir} onSort={onSort} />
            <SortableTableHead field="pctOfPortfolio" label="%" currentSort={sort} dir={dir} onSort={onSort} />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data!.byAssetType.map((row) => (
            <TableRow key={`assetType|${row.assetType}|${row.currency}`}>
              <TableCell>Asset type</TableCell>
              <TableCell>
                {row.assetType} ({row.currency})
              </TableCell>
              <TableCell>{formatMoney(row.marketValue, row.currency)}</TableCell>
              <TableCell>{safePct(row.percentage)}</TableCell>
            </TableRow>
          ))}
          {data!.bySecurity.slice(0, 20).map((row) => (
            <TableRow key={`security|${row.securityId}|${row.currency}`}>
              <TableCell>Security</TableCell>
              <TableCell>
                {row.symbol} ({row.currency})
              </TableCell>
              <TableCell>{formatMoney(row.marketValue, row.currency)}</TableCell>
              <TableCell>{safePct(row.percentage)}</TableCell>
            </TableRow>
          ))}
          {data!.byAccount.map((row) => (
            <TableRow key={`account|${row.accountId}|${row.currency}`}>
              <TableCell>Account</TableCell>
              <TableCell>
                {row.accountName} ({row.currency})
              </TableCell>
              <TableCell>{formatMoney(row.marketValue, row.currency)}</TableCell>
              <TableCell>{safePct(row.percentage)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </TableCard>
    </>
  )
}

/* ---------------------- Shared date-filter UI ---------------------- */

type DateFilterProps = {
  dateFrom: string
  dateTo: string
  onFromChange: (v: string) => void
  onToChange: (v: string) => void
}

function DateRangeFilter({ dateFrom, dateTo, onFromChange, onToChange }: DateFilterProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 mb-4">
      <label className="flex items-center gap-1 text-sm">
        <span className="text-muted-foreground">From</span>
        <input
          type="date"
          value={dateFrom}
          onChange={(e) => onFromChange(e.target.value)}
          className="border border-border bg-card rounded-md px-2 py-1 text-sm"
        />
      </label>
      <label className="flex items-center gap-1 text-sm">
        <span className="text-muted-foreground">To</span>
        <input
          type="date"
          value={dateTo}
          onChange={(e) => onToChange(e.target.value)}
          className="border border-border bg-card rounded-md px-2 py-1 text-sm"
        />
      </label>
    </div>
  )
}

/* ---------------------- Shared date-range data fetch ---------------------- */

function buildDateQuery(dateFrom: string, dateTo: string): string {
  const params = new URLSearchParams()
  if (dateFrom) params.set('dateFrom', dateFrom)
  if (dateTo) params.set('dateTo', dateTo)
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

type DateRangeFetchState<T> = {
  dateFrom: string
  dateTo: string
  setDateFrom: (v: string) => void
  setDateTo: (v: string) => void
  data: T | null
  loading: boolean
  err: string | null
}

function useDateRangeFetch<T>(endpoint: string, errorMessage: string): DateRangeFetchState<T> {
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  const fetchData = useCallback(
    async (from: string, to: string) => {
      setLoading(true)
      setErr(null)
      try {
        const qs = buildDateQuery(from, to)
        const res = await getJson<T>(`${endpoint}${qs}`)
        setData(res)
      } catch (e) {
        setErr(e instanceof Error ? e.message : errorMessage)
      } finally {
        setLoading(false)
      }
    },
    [endpoint, errorMessage],
  )

  useEffect(() => {
    void fetchData(dateFrom, dateTo)
  }, [fetchData, dateFrom, dateTo])

  return { dateFrom, dateTo, setDateFrom, setDateTo, data, loading, err }
}

type DateRangePanelProps<T> = {
  state: DateRangeFetchState<T>
  isEmpty: (data: T) => boolean
  emptyMessage: string
  children: (data: T | null, loading: boolean) => ReactNode
}

function isPanelEmpty<T>(
  loading: boolean,
  data: T | null,
  isEmpty: (data: T) => boolean,
): boolean {
  if (loading) return false
  if (!data) return true
  return isEmpty(data)
}

function DateRangePanel<T>({ state, isEmpty, emptyMessage, children }: DateRangePanelProps<T>) {
  const { dateFrom, dateTo, setDateFrom, setDateTo, data, loading, err } = state
  if (err) return <p className="error">{err}</p>
  const filter = (
    <DateRangeFilter
      dateFrom={dateFrom}
      dateTo={dateTo}
      onFromChange={setDateFrom}
      onToChange={setDateTo}
    />
  )
  const body = isPanelEmpty(loading, data, isEmpty) ? (
    <Card>
      <p className="muted">{emptyMessage}</p>
    </Card>
  ) : (
    children(data, loading)
  )
  return (
    <>
      {filter}
      {body}
    </>
  )
}

/* ---------------------- Income tab ---------------------- */

function IncomePanel() {
  const state = useDateRangeFetch<PortfolioIncome>(
    '/api/portfolio/income',
    'Could not load income',
  )
  return (
    <DateRangePanel
      state={state}
      isEmpty={(d) => d.byMonth.length === 0 && d.totals.length === 0}
      emptyMessage="No dividend or interest activity yet. Import investment statements to populate this view."
    >
      {(data, loading) => <IncomeBody data={data} loading={loading} />}
    </DateRangePanel>
  )
}

function IncomeBody({ data, loading }: { data: PortfolioIncome | null; loading: boolean }) {
  if (!data) return <section className="transactionsStats" aria-busy={loading} />
  return (
    <>
      <section className="transactionsStats" aria-busy={loading}>
        {data.totals.map((row) => (
          <StatCard
            key={row.currency}
            label={`${row.currency} total income`}
            value={formatMoney(row.total, row.currency)}
            hint={`Dividends ${formatMoney(row.dividend, row.currency)} · Interest ${formatMoney(row.interest, row.currency)}`}
          />
        ))}
      </section>

      <IncomeMonthlyChart data={data} />

      <IncomeBySecurityTable rows={data.bySecurity} loading={loading} />
    </>
  )
}

type IncomeBySecurityRowData = PortfolioIncome['bySecurity'][number]

function IncomeBySecurityTable({
  rows,
  loading,
}: {
  rows: IncomeBySecurityRowData[]
  loading: boolean
}) {
  const showEmpty = !loading && rows.length === 0
  return (
    <TableCard
      className="mt-4"
      title="By security"
      description="Top securities by total income (dividends + interest)."
    >
      <TableHeader>
        <TableRow>
          <TableHead>Symbol</TableHead>
          <TableHead>Currency</TableHead>
          <TableHead>Dividend</TableHead>
          <TableHead>Interest</TableHead>
          <TableHead>Total</TableHead>
          <TableHead>Events</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.slice(0, 20).map((row) => (
          <IncomeBySecurityRow key={`${row.securityId ?? 'null'}|${row.currency}`} row={row} />
        ))}
        {showEmpty && (
          <EmptyTableRow
            colSpan={6}
            title="No income by security."
            description="Dividends and interest appear here once imported."
          />
        )}
      </TableBody>
    </TableCard>
  )
}

function IncomeBySecurityRow({ row }: { row: IncomeBySecurityRowData }) {
  return (
    <TableRow>
      <TableCell>
        <SymbolLink
          securityId={row.securityId}
          symbol={row.symbol}
          currency={row.currency}
        />
      </TableCell>
      <TableCell>{row.currency}</TableCell>
      <TableCell>{formatMoney(row.dividend, row.currency)}</TableCell>
      <TableCell>{formatMoney(row.interest, row.currency)}</TableCell>
      <TableCell>{formatMoney(row.total, row.currency)}</TableCell>
      <TableCell>{row.activityCount}</TableCell>
    </TableRow>
  )
}

function SymbolLink({
  securityId,
  symbol,
  name,
  assetType,
  currency,
}: {
  securityId: number | null
  symbol: string | null
  name?: string | null
  assetType?: string | null
  currency?: string | null
}) {
  if (securityId == null || !symbol) return <>{symbol ?? '—'}</>
  return (
    <span className="flex items-center gap-2">
      <SecurityLogo
        size="sm"
        symbol={symbol}
        name={name}
        assetType={assetType}
        currency={currency}
      />
      <Link
        to={`/portfolio/security/${securityId}`}
        className="text-foreground underline-offset-2 hover:underline"
      >
        {symbol}
      </Link>
    </span>
  )
}

function IncomeMonthlyChart({ data }: { data: PortfolioIncome }) {
  const currencies = useMemo(() => {
    const set = new Set<string>()
    for (const row of data.byMonth) set.add(row.currency)
    return [...set].sort()
  }, [data])
  const [currency, setCurrency] = useState<string>(currencies[0] ?? '')
  useEffect(() => {
    if (currencies.length > 0 && !currencies.includes(currency)) {
      setCurrency(currencies[0])
    }
  }, [currencies, currency])

  const rows = useMemo(
    () => data.byMonth.filter((r) => r.currency === currency),
    [data, currency],
  )

  return (
    <Card>
      <SectionHeader
        title="Income by month"
        description="Stacked dividend + interest by month."
        actions={
          currencies.length > 1 ? (
            <select
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
              className="border border-border bg-card rounded-md px-2 py-1 text-sm"
            >
              {currencies.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          ) : null
        }
      />
      <div style={{ width: '100%', height: 280 }}>
        <ResponsiveContainer>
          <BarChart data={rows}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="month" tick={{ fontSize: 11 }} />
            <YAxis tick={{ fontSize: 11 }} tickFormatter={(v: number) => `${v}`} />
            <Tooltip
              formatter={(value, name) => {
                const v = typeof value === 'number' ? value : Number(value)
                if (!Number.isFinite(v)) return ''
                return [formatMoney(v, currency), String(name)]
              }}
            />
            <Legend />
            <Bar
              dataKey="dividend"
              stackId="income"
              fill={colorFor(0)}
              name="Dividend"
            />
            <Bar
              dataKey="interest"
              stackId="income"
              fill={colorFor(1)}
              name="Interest"
            />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </Card>
  )
}

/* ---------------------- Realized tab ---------------------- */

function RealizedPanel() {
  const state = useDateRangeFetch<PortfolioRealized>(
    '/api/portfolio/realized',
    'Could not load realized P&L',
  )
  return (
    <DateRangePanel
      state={state}
      isEmpty={(d) => d.events.length === 0 && d.unmatchedSells === 0}
      emptyMessage="No realized SELL events yet. Realized gain/loss appears here after a sell activity is imported."
    >
      {(data, loading) => <RealizedBody data={data} loading={loading} />}
    </DateRangePanel>
  )
}

type RealizedEvent = PortfolioRealized['events'][number]
type RealizedEventWithRunning = RealizedEvent & { runningTotal: number }
type RealizedBySecurityRowData = PortfolioRealized['bySecurity'][number]

function withRunningTotal(events: RealizedEvent[]): RealizedEventWithRunning[] {
  const runningByCurrency = new Map<string, number>()
  return events.map((ev) => {
    const prev = runningByCurrency.get(ev.currency) ?? 0
    const next = prev + ev.realizedGain
    runningByCurrency.set(ev.currency, next)
    return { ...ev, runningTotal: next }
  })
}

function RealizedBody({
  data,
  loading,
}: {
  data: PortfolioRealized | null
  loading: boolean
}) {
  if (!data) return <section className="transactionsStats" aria-busy={loading} />
  const eventsWithRunning = withRunningTotal(data.events)
  return (
    <>
      <RealizedTotalsSection totals={data.totals} loading={loading} />
      {data.unmatchedSells > 0 && (
        <p className="mt-2 text-sm text-muted-foreground">
          {`${data.unmatchedSells} ${data.unmatchedSells === 1 ? 'sell is' : 'sells are'} not included: no matching purchase was found.`}
        </p>
      )}
      <RealizedBySecurityTable rows={data.bySecurity} />
      <RealizedEventsTable events={eventsWithRunning} />
    </>
  )
}

function RealizedTotalsSection({
  totals,
  loading,
}: {
  totals: PortfolioRealized['totals']
  loading: boolean
}) {
  return (
    <section className="transactionsStats" aria-busy={loading}>
      {totals.map((row) => (
        <StatCard
          key={row.currency}
          label={`${row.currency} realized to date`}
          value={formatMoney(row.realizedGain, row.currency)}
          hint={`${row.eventCount} sell event${row.eventCount === 1 ? '' : 's'}`}
        />
      ))}
    </section>
  )
}

function RealizedBySecurityTable({ rows }: { rows: RealizedBySecurityRowData[] }) {
  return (
    <TableCard
      className="mt-4"
      title="By security"
      description="Realized gain/loss aggregated per ticker."
    >
      <TableHeader>
        <TableRow>
          <TableHead>Symbol</TableHead>
          <TableHead>Name</TableHead>
          <TableHead>Currency</TableHead>
          <TableHead>Realized gain</TableHead>
          <TableHead>Sells</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={`${row.securityId ?? row.symbol}|${row.currency}`}>
            <TableCell>
              <SymbolLink
                securityId={row.securityId}
                symbol={row.symbol}
                name={row.name}
                currency={row.currency}
              />
            </TableCell>
            <TableCell>{row.name ?? '—'}</TableCell>
            <TableCell>{row.currency}</TableCell>
            <TableCell>{formatMoney(row.realizedGain, row.currency)}</TableCell>
            <TableCell>{row.eventCount}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </TableCard>
  )
}

function RealizedEventsTable({ events }: { events: RealizedEventWithRunning[] }) {
  return (
    <TableCard
      className="mt-4"
      title="Events"
      description="Every SELL with the prevailing ACB-per-unit at the time of sale and the running cumulative realized total."
    >
      <TableHeader>
        <TableRow>
          <TableHead>Date</TableHead>
          <TableHead>Account</TableHead>
          <TableHead>Symbol</TableHead>
          <TableHead>Qty sold</TableHead>
          <TableHead>Proceeds</TableHead>
          <TableHead>ACB / unit</TableHead>
          <TableHead>Realized</TableHead>
          <TableHead>Running</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((ev) => (
          <TableRow key={ev.activityId}>
            <TableCell>{ev.tradeDate}</TableCell>
            <TableCell>{ev.accountName}</TableCell>
            <TableCell>
              <SymbolLink
                securityId={ev.securityId}
                symbol={ev.symbol}
                currency={ev.currency}
              />
            </TableCell>
            <TableCell>{ev.qtySold}</TableCell>
            <TableCell>{formatMoney(ev.proceeds, ev.currency)}</TableCell>
            <TableCell>{formatMoney(ev.acbAtSale, ev.currency)}</TableCell>
            <TableCell>{formatMoney(ev.realizedGain, ev.currency)}</TableCell>
            <TableCell>{formatMoney(ev.runningTotal, ev.currency)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </TableCard>
  )
}

