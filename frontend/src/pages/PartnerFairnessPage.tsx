import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Alert } from '@connor-adams/designsystem'
import { Card, CardContent, CardHeader, CardTitle } from '@connor-adams/designsystem'
import { EmptyState } from '@connor-adams/designsystem'
import { FilterBar, type QuickRange } from '@/components/ui/filter-bar'
import { PageHeader } from '@/components/ui/page-header'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@connor-adams/designsystem'
import { getJson, patchJson } from '../lib/api'
import {
  fromDateInputValue,
  getRelativeDateRange,
  toDateInputValue,
  todayDateInputValue,
} from '../lib/dateInput'
import { formatMoney } from '../lib/formatMoney'
import { summaryQueryString } from '../lib/summaryQuery'
import { useSessionState } from '../lib/useSessionState'
import type {
  PartnerFairnessByCurrency,
  PartnerFairnessContact,
  PartnerFairnessMonthlyContact,
  PartnerFairnessMonthlyPoint,
  PartnerFairnessMonthlyResponse,
  PartnerFairnessResponse,
  PartnerSettlementRecommendation,
  PartnerSettlementRecommendationContact,
  PartnerSettlementRecommendationResponse,
  PaybackEntry,
} from '../types/api'

/**
 * #375 — settings shape for the `excludeNonPartnerInflows` knob. Imported
 * by reference (matches backend) so the dashboard can read + persist it
 * via /api/settings/cashflow.
 */
type CashflowSettingsResponse = {
  excludeNonPartnerInflows: boolean
}

const DEFAULT_PARTNER_CURRENCY = 'CAD'

/**
 * Anchor for default-range calculations: UTC midnight of the user's local
 * calendar day. Keeps the derived YYYY-MM-DD strings stable across timezones
 * (issue #280).
 */
function localTodayUtcMidnight(): Date {
  return fromDateInputValue(todayDateInputValue())!
}

function getYearToDate(): { from: string; to: string } {
  const to = localTodayUtcMidnight()
  const from = new Date(Date.UTC(to.getUTCFullYear(), 0, 1))
  return { from: toDateInputValue(from), to: toDateInputValue(to) }
}

/**
 * /partner — shared-finance fairness dashboard (issue #207). Aggregates the
 * three GET /api/partner/* endpoints into one page:
 *   - /fairness → per-contact per-currency summary (balance, paidMore, breakdown, largest)
 *   - /monthly → historical trend per contact
 *   - /settlement-recommendation → suggested next settlement per contact
 *
 * Filters: currency + date range. Default view is "all time" so the
 * settlement recommendation reflects the true lifetime balance.
 */
export function PartnerFairnessPage() {
  const [currency, setCurrency] = useSessionState(
    'partner.currency',
    DEFAULT_PARTNER_CURRENCY,
  )
  const [dateFrom, setDateFrom] = useSessionState('partner.dateFrom', '')
  const [dateTo, setDateTo] = useSessionState('partner.dateTo', '')

  const [contacts, setContacts] = useState<PartnerFairnessContact[]>([])
  const [monthlyByContact, setMonthlyByContact] = useState<PartnerFairnessMonthlyContact[]>([])
  const [recsByContact, setRecsByContact] = useState<PartnerSettlementRecommendationContact[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  /**
   * #375 — local mirror of the `excludeNonPartnerInflows` preference. Null
   * during the first /api/settings/cashflow GET so the page doesn't fire a
   * partner request with a guessed value. Once loaded, flipping the toggle
   * writes through to the settings endpoint AND re-queries the fairness
   * routes so the UI reflects the new partition immediately.
   */
  const [excludeNonPartnerInflows, setExcludeNonPartnerInflows] =
    useState<boolean | null>(null)
  const [togglePersisting, setTogglePersisting] = useState(false)

  const qs = useMemo(() => {
    const base = summaryQueryString({ currency, dateFrom, dateTo })
    if (excludeNonPartnerInflows == null) return base
    const sep = base ? '&' : '?'
    return `${base}${sep}excludeNonPartnerInflows=${excludeNonPartnerInflows ? 'true' : 'false'}`
  }, [currency, dateFrom, dateTo, excludeNonPartnerInflows])

  // #375 — load the user's persisted toggle preference once on mount.
  useEffect(() => {
    let cancelled = false
    getJson<CashflowSettingsResponse>('/api/settings/cashflow')
      .then((s) => {
        if (cancelled) return
        setExcludeNonPartnerInflows(s.excludeNonPartnerInflows)
      })
      .catch(() => {
        // If we can't read settings (e.g. auth bounce on first paint), the
        // backend will fall back to the default (true) in its own resolver.
        // Drive the UI to the same default so the toggle isn't stuck.
        if (!cancelled) setExcludeNonPartnerInflows(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // #375 — flip handler: optimistic local update + write-through to the
  // settings endpoint so the next visit defaults to the same view.
  async function toggleExcludeNonPartner(next: boolean) {
    setExcludeNonPartnerInflows(next)
    setTogglePersisting(true)
    try {
      await patchJson<CashflowSettingsResponse>('/api/settings/cashflow', {
        excludeNonPartnerInflows: next,
      })
    } catch (e) {
      setErr(
        e instanceof Error
          ? `Toggle saved locally but could not persist: ${e.message}`
          : 'Toggle persistence failed',
      )
    } finally {
      setTogglePersisting(false)
    }
  }

  const quickRanges = useMemo<QuickRange[]>(
    () => [
      { key: '30d', label: '30 days', ...getRelativeDateRange(30) },
      { key: '90d', label: '90 days', ...getRelativeDateRange(90) },
      { key: 'ytd', label: 'YTD', ...getYearToDate() },
      { key: 'all', label: 'All time', from: '', to: '' },
    ],
    [],
  )

  useEffect(() => {
    // #375 — wait for the settings GET to land so the first partner request
    // already carries the user's persisted toggle.
    if (excludeNonPartnerInflows == null) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    Promise.all([
      getJson<PartnerFairnessResponse>(`/api/partner/fairness${qs}`),
      getJson<PartnerFairnessMonthlyResponse>(`/api/partner/monthly${qs}`),
      getJson<PartnerSettlementRecommendationResponse>(
        `/api/partner/settlement-recommendation${qs}`,
      ),
    ])
      .then(([f, m, r]) => {
        if (cancelled) return
        setContacts(f.contacts)
        setMonthlyByContact(m.contacts)
        setRecsByContact(r.contacts)
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : 'Error')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [qs, excludeNonPartnerInflows])

  return (
    <>
      <PageHeader
        title="Partner fairness"
        description="Shared spending, who covered what, and the next settlement."
      />
      <Card className="mb-4">
          <FilterBar
            currency={currency}
            onCurrencyChange={(v) => setCurrency(v || DEFAULT_PARTNER_CURRENCY)}
            dateFrom={dateFrom}
            dateTo={dateTo}
            onDateChange={(from, to) => {
              setDateFrom(from)
              setDateTo(to)
            }}
            quickRanges={quickRanges}
            quickRangesLabel="Range"
          />
          {/* #375 — exclude non-partner inflows toggle. Default ON, persisted
              in CashflowSettings. Tooltip explains exactly what gets dropped
              so the user has visibility into the filter. */}
          <label
            htmlFor="partner-exclude-non-partner"
            className="mb-3 mt-3 flex flex-wrap items-center gap-3"
            title="When on, positive-amount shared rows whose counterparty contact is not marked Partner (or has no contact) are excluded from the fairness totals, balance, and settlement recommendation."
          >
            <input
              id="partner-exclude-non-partner"
              type="checkbox"
              checked={excludeNonPartnerInflows ?? true}
              disabled={excludeNonPartnerInflows == null || togglePersisting}
              onChange={(e) => void toggleExcludeNonPartner(e.target.checked)}
            />
            <span>Exclude non-partner inflows</span>
            {togglePersisting && (
              <span className="text-xs text-muted-foreground">Saving…</span>
            )}
          </label>
      </Card>

      {err && (
        <Alert variant="error" className="mb-4">
          {err}
        </Alert>
      )}

      {loading ? (
        <Card>
          <CardContent className="pt-6">
            <p className="text-sm leading-6 text-muted-foreground">Loading…</p>
          </CardContent>
        </Card>
      ) : contacts.length === 0 ? (
        <EmptyState
          title="No shared activity yet"
          description="Tag transactions as split or with a contact to start tracking partner fairness."
        />
      ) : (
        <div className="grid gap-4">
          {contacts.map((contact) => {
            const monthly = monthlyByContact.find((m) => m.contactId === contact.contactId)?.points ?? []
            const recs = recsByContact.find((r) => r.contactId === contact.contactId)?.recommendations ?? []
            return (
              <section key={contact.contactId ?? 'unassigned'} className="mb-8">
                <h2 className="mb-3 text-lg font-semibold">
                  {contact.contactName}
                  {!contact.isPartner ? <span className="ml-2 text-sm text-muted-foreground">(other balance)</span> : null}
                </h2>
                <div className="grid gap-4">
                  {contact.byCurrency.map((byCurrency) => (
                    <PartnerFairnessSection
                      key={byCurrency.currency}
                      data={byCurrency}
                      otherName={otherNameOf(contact)}
                      monthly={monthly.filter((p) => p.currency === byCurrency.currency)}
                      recommendation={recs.find(
                        (r) => r.currency === byCurrency.currency,
                      )}
                    />
                  ))}
                </div>
                <PaybackList paybacks={contact.paybacks} />
              </section>
            )
          })}
        </div>
      )}
    </>
  )
}

/** Name of a contact who is not the partner, so nobody else gets called "partner". */
function otherNameOf(contact: PartnerFairnessContact): string | null {
  return contact.isPartner || contact.contactId == null ? null : contact.contactName
}

function directionLabel(
  d: 'partner_owes_me' | 'i_owe_partner' | 'even',
  otherName: string | null,
): string {
  if (d === 'partner_owes_me') return `${otherName ?? 'Partner'} owes you`
  if (d === 'i_owe_partner') return `You owe ${otherName ?? 'partner'}`
  return 'Even'
}

function recommendationLabel(
  d: 'partner_pays_you' | 'you_pay_partner' | 'none',
  otherName: string | null,
): string {
  if (d === 'partner_pays_you') return `${otherName ?? 'Partner'} pays you`
  if (d === 'you_pay_partner') return `You pay ${otherName ?? 'partner'}`
  return 'You are square'
}

function shareColumnLabel(otherName: string | null): string {
  return otherName ? `${otherName}'s share` : 'Partner share'
}

function transfersHint(otherName: string | null): string {
  return otherName
    ? `Loans to and repayments from ${otherName} in the selected range.`
    : 'Direct money transfers between you and your partner in the selected range.'
}

function PaybackList({ paybacks }: { paybacks: PaybackEntry[] }) {
  if (paybacks.length === 0) return null
  return (
    <div className="mt-4">
      <h3 className="mb-2 text-sm font-medium text-muted-foreground">Paybacks</h3>
      <ul className="grid gap-1">
        {paybacks.map((p, i) => (
          <li key={`${p.txnId ?? 'settle'}-${i}`} className="flex items-center justify-between text-sm">
            <span className="flex items-center gap-2">
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
                {p.source === 'transfer' ? 'bank transfer' : 'manual'}
              </span>
              <span>{p.date}</span>
              <span className="text-muted-foreground">{p.note ?? ''}</span>
            </span>
            <span className={p.direction === 'partner_paid_me' ? 'text-positive' : 'text-negative'}>
              {p.direction === 'partner_paid_me' ? '+' : '−'}{formatMoney(p.amount, p.currency)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function PartnerFairnessSection({
  data,
  otherName,
  monthly,
  recommendation,
}: {
  data: PartnerFairnessByCurrency
  otherName: string | null
  monthly: PartnerFairnessMonthlyPoint[]
  recommendation: PartnerSettlementRecommendation | undefined
}) {
  const cur = data.currency
  const shareLabel = shareColumnLabel(otherName)
  return (
    <section className="grid gap-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xl font-semibold">{cur}</h3>
        <p className="mb-0 text-sm text-muted-foreground">
          {data.sharedTransactionCount} shared transaction
          {data.sharedTransactionCount === 1 ? '' : 's'} in range
        </p>
      </header>

      {/* AC1 + AC2 + AC3 + AC4 — summary stats. */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Shared this month"
          value={formatMoney(data.currentMonthSharedSpend, cur)}
          hint="Total shared purchases the current calendar month"
        />
        <StatCard
          label="You covered"
          value={formatMoney(data.paidMore.youCovered, cur)}
          hint="Your out-of-pocket share of shared spend in range"
        />
        <StatCard
          label="Running balance"
          value={formatMoney(Math.abs(data.balance), cur)}
          hint={directionLabel(data.direction, otherName)}
          tone={
            data.direction === 'partner_owes_me'
              ? 'inflow'
              : data.direction === 'i_owe_partner'
                ? 'outflow'
                : 'neutral'
          }
        />
        <StatCard
          label="Settlement"
          value={
            recommendation && recommendation.direction !== 'none'
              ? formatMoney(recommendation.amount, cur)
              : '—'
          }
          hint={
            recommendation
              ? recommendationLabel(recommendation.direction, otherName)
              : 'No outstanding balance'
          }
          tone={
            recommendation?.direction === 'partner_pays_you'
              ? 'inflow'
              : recommendation?.direction === 'you_pay_partner'
                ? 'outflow'
                : 'neutral'
          }
        />
      </div>

      {/* #375 — partner_inflows / non_partner_inflows split. Always
          rendered; the second tile is greyed-out hint when the user is
          actively excluding it from the totals. */}
      <div className="grid gap-3 sm:grid-cols-2">
        <StatCard
          label="Partner inflows"
          value={formatMoney(data.partnerInflows, cur)}
          hint="Positive-amount shared rows whose counterparty is your partner."
          tone="inflow"
        />
        <StatCard
          label="Non-partner inflows"
          value={formatMoney(data.nonPartnerInflows, cur)}
          hint="Positive-amount shared rows from side gigs, reimbursements, gifts."
          tone="neutral"
        />
      </div>

      {/* Direct transfers — transparency line; only rendered when non-zero.
          The headline balance already nets these out; this is for visibility. */}
      {(data.partnerTransfers.in > 0 || data.partnerTransfers.out > 0) && (
        <div className="grid gap-3 sm:grid-cols-2">
          <StatCard
            label="Direct transfers"
            value={`${formatMoney(data.partnerTransfers.in, cur)} in · ${formatMoney(data.partnerTransfers.out, cur)} out`}
            hint={transfersHint(otherName)}
            tone="neutral"
          />
        </div>
      )}

      {/* AC5 — category breakdown of shared spend. */}
      <Card>
        <CardHeader>
          <CardTitle>Category breakdown</CardTitle>
        </CardHeader>
        <CardContent>
          {data.categoryBreakdown.length === 0 ? (
            <p className="text-sm leading-6 text-muted-foreground">No categorized shared spend in range.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Category</TableHead>
                  <TableHead className="text-right">Shared spend</TableHead>
                  <TableHead className="text-right">Your share</TableHead>
                  <TableHead className="text-right">{shareLabel}</TableHead>
                  <TableHead className="text-right">Txns</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.categoryBreakdown.map((row) => (
                  <TableRow key={row.category}>
                    <TableCell>{row.category}</TableCell>
                    <TableCell className="text-right">
                      {formatMoney(row.sharedSpend, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(row.myShare, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(row.partnerShare, cur)}
                    </TableCell>
                    <TableCell className="text-right">{row.transactionCount}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* AC6 — historical fairness trend. */}
      <Card>
        <CardHeader>
          <CardTitle>Monthly trend</CardTitle>
        </CardHeader>
        <CardContent>
          {monthly.length === 0 ? (
            <p className="text-sm leading-6 text-muted-foreground">No monthly shared activity in range.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Month</TableHead>
                  <TableHead className="text-right">Shared spend</TableHead>
                  <TableHead className="text-right">{shareLabel}</TableHead>
                  <TableHead className="text-right">Settlement Δ</TableHead>
                  <TableHead className="text-right">Net Δ</TableHead>
                  <TableHead className="text-right">Cumulative balance</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {monthly.map((p) => (
                  <TableRow key={`${p.currency}-${p.month}`}>
                    <TableCell>{p.month}</TableCell>
                    <TableCell className="text-right">
                      {formatMoney(p.sharedSpend, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(p.partnerShare, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(p.settlementDelta, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(p.netDelta, cur)}
                    </TableCell>
                    <TableCell className="text-right font-medium">
                      {formatMoney(p.cumulativeBalance, cur)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* AC7 — largest shared transactions. */}
      <Card>
        <CardHeader>
          <CardTitle>Largest shared transactions</CardTitle>
        </CardHeader>
        <CardContent>
          {data.largestShared.length === 0 ? (
            <p className="text-sm leading-6 text-muted-foreground">No shared transactions in range.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Merchant</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead className="text-right">{shareLabel}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.largestShared.map((row) => (
                  <TableRow key={row.txnId}>
                    <TableCell>{row.date}</TableCell>
                    <TableCell>
                      <Link
                        to={`/transactions?merchant=${encodeURIComponent(row.merchant)}`}
                        className="underline-offset-2 hover:underline"
                      >
                        {row.merchant}
                      </Link>
                    </TableCell>
                    <TableCell>{row.category ?? 'Uncategorized'}</TableCell>
                    <TableCell className="text-right">
                      {formatMoney(row.amount, cur)}
                    </TableCell>
                    <TableCell className="text-right">
                      {formatMoney(row.partnerShare, cur)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </section>
  )
}

/**
 * Minimal local stat card. The shared `<StatCard>` primitive renders as a
 * full-width block; here we want a compact tile grid driven by Tailwind
 * utilities, which is simpler to inline than wedge into the existing API.
 */
function StatCard({
  label,
  value,
  hint,
  tone = 'neutral',
}: {
  label: string
  value: string
  hint: string
  tone?: 'inflow' | 'outflow' | 'neutral'
}) {
  const valueTone =
    tone === 'inflow'
      ? 'text-positive'
      : tone === 'outflow'
        ? 'text-negative'
        : 'text-foreground'
  return (
    <Card>
      <CardContent className="pt-6">
        <p className="text-xs uppercase tracking-wide text-muted-foreground">
          {label}
        </p>
        <p className={`mt-1 text-2xl font-semibold ${valueTone}`}>{value}</p>
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  )
}
